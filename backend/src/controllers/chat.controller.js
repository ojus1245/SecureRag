const config = require('../config/config');
const ragService = require('../services/rag.service');
const aiService = require('../services/ai.service');
const auditService = require('../services/audit.service');
const Conversation = require('../models/Conversation');
const logger = require('../utils/logger');
const crypto = require('crypto');
const aiClient = require('../utils/aiClient');
const { runLocalSafetyCheck } = require('../utils/safetyFallback');
const mongoose = require('mongoose');

class ChatController {
  /**
   * @desc    Check message safety before sending
   * @route   POST /api/chat/safety-check
   * @access  Private
   */
  async checkSafety(req, res) {
    try {
      const { text } = req.body;

      if (!text) {
        return res.status(400).json({
          success: false,
          message: 'Text is required for safety check'
        });
      }

      try {
        const aiServiceUrl = config.aiService.url;
        
        const response = await aiClient.post(
          `${aiServiceUrl}/safety/check`,
          { text },
          { timeout: 10000 }
        );

        return res.status(200).json({
          success: true,
          safe: response.data.safe !== false,
          score: response.data.score || 0.9,
          reason: response.data.reason || 'Content passed safety check',
          category: response.data.category || 'safe'
        });
      } catch (aiError) {
        logger.warn('AI service unavailable, using fallback safety check');
        const fallback = runLocalSafetyCheck(text);
        return res.status(200).json({
          success: true,
          safe: fallback.safe,
          score: fallback.score,
          reason: fallback.reason,
          category: fallback.category
        });
      }
    } catch (error) {
      logger.error('Safety check error:', error);
      res.status(500).json({
        success: false,
        message: 'Safety check failed'
      });
    }
  }

  /**
   * @desc    Process chat query
   * @route   POST /api/chat/query
   * @access  Private
   */
  async query(req, res) {
    try {
      const { 
        query, 
        conversationId, 
        maxResults = 5, 
        temperature = 0.7,
        stream = false,
        documentId = null,
        specificDocumentId = null
      } = req.body;

      const targetDocId = documentId || specificDocumentId;

      if (!query || query.trim().length < 3) {
        return res.status(400).json({
          success: false,
          message: 'Query must be at least 3 characters long'
        });
      }

      if (query.length > 1000) {
        return res.status(400).json({
          success: false,
          message: 'Query too long. Maximum 1000 characters allowed'
        });
      }

      const activeConversationId = conversationId || `conv-${Date.now()}`;

      // Notify WebSocket subscribers about retrieval start
      if (req.app.broadcastToChannel) {
        req.app.broadcastToChannel(`conversation:${activeConversationId}`, {
          type: 'retrieval_status',
          status: 'retrieving',
          message: 'Searching documents in knowledge base...'
        }, req.user._id.toString());
      }

      // P6: Run safety check and document retrieval in parallel; discard retrieval if unsafe
      const safetyPromise = (async () => {
        try {
          const aiServiceUrl = config.aiService.url;
          const safetyResponse = await aiClient.post(
            `${aiServiceUrl}/safety/check`,
            { text: query },
            { timeout: 10000 }
          );
          return {
            safe: safetyResponse.data.safe !== false,
            reason: safetyResponse.data.reason,
            score: safetyResponse.data.score
          };
        } catch (safetyError) {
          logger.warn('AI safety check unavailable during query, using local rules');
          return runLocalSafetyCheck(query);
        }
      })();

      const retrievalPromise = ragService
        .retrieveRelevantDocuments(query, req.user._id, maxResults, targetDocId)
        .catch((retrievalError) => {
          logger.warn('Document retrieval had issues, falling back to general AI generation:', retrievalError.message);
          return { documents: [] };
        });

      const [safetyCheck, retrievalResult] = await Promise.all([safetyPromise, retrievalPromise]);

      if (req.app.broadcastToChannel) {
        req.app.broadcastToChannel(`conversation:${activeConversationId}`, {
          type: 'safety_check',
          ...safetyCheck
        }, req.user._id.toString());
      }

      if (!safetyCheck.safe) {
        try {
          await auditService.logEvent({
            userId: req.user._id,
            username: req.user.username,
            action: 'SECURITY_EVENT',
            resourceType: 'chat',
            details: {
              query: query.substring(0, 100),
              reason: safetyCheck.reason
            },
            status: 'warning',
            ipAddress: req.ip,
            userAgent: req.get('user-agent')
          });
        } catch (auditError) {
          logger.warn('Audit log failed');
        }

        return res.status(400).json({
          success: false,
          message: 'Query contains content that violates safety policies',
          reason: safetyCheck.reason
        });
      }

      const docs = (retrievalResult && retrievalResult.documents) ? retrievalResult.documents : [];

      // Generate response (stream via WebSocket when stream=true)
      let response;
      try {
        if (stream) {
          response = await aiService.streamResponse(
            query,
            docs,
            {
              userId: req.user._id,
              temperature,
              maxResults,
              conversationId: activeConversationId
            },
            (chunk) => {
              if (req.app.broadcastToChannel) {
                req.app.broadcastToChannel(`conversation:${activeConversationId}`, {
                  type: 'stream_chunk',
                  chunk,
                  conversationId: activeConversationId
                }, req.user._id.toString());
              }
            }
          );
          if (req.app.broadcastToChannel) {
            req.app.broadcastToChannel(`conversation:${activeConversationId}`, {
              type: 'stream_end',
              conversationId: activeConversationId,
              citations: response.citations || []
            }, req.user._id.toString());
          }
        } else {
          response = await aiService.generateResponse(
            query,
            docs,
            {
              userId: req.user._id,
              temperature,
              maxResults,
              conversationId: activeConversationId
            }
          );
        }
      } catch (generationError) {
        logger.error('Response generation failed:', generationError);
        console.error('CHAT GENERATION ERROR:', generationError.message, generationError.stack);
        // Fallback response when generation fails
        response = {
          text: `I received your question: "${query}". However, the AI response service encountered a temporary error. If you have uploaded documents, please ensure they have been indexed.`,
          citations: [],
          confidence: 0.5
        };
      }

      // Format sources
      const sources = docs.map(doc => ({
        id: doc._id || doc.id,
        title: doc.title,
        relevanceScore: doc.relevanceScore,
        classification: doc.classification,
        department: doc.department
      }));

      // Persist in MongoDB Conversation
      try {
        let conv = await Conversation.findOne({
          $or: [
            { id: activeConversationId },
            { _id: mongoose.Types.ObjectId.isValid(activeConversationId) ? activeConversationId : null }
          ],
          userId: req.user._id
        });

        const shortTitle = query.length > 40 ? query.substring(0, 37) + '...' : query;

        if (!conv) {
          conv = new Conversation({
            id: activeConversationId,
            userId: req.user._id,
            title: shortTitle,
            isActive: true,
            messages: []
          });
        } else {
          conv.isActive = true;
        }

        const userMsg = {
          id: `msg-user-${Date.now()}`,
          role: 'user',
          content: query,
          timestamp: new Date()
        };

        const asstMsg = {
          id: `msg-asst-${Date.now()}`,
          role: 'assistant',
          content: response.text,
          citations: response.citations || [],
          sources: sources,
          timestamp: new Date()
        };

        conv.messages.push(userMsg, asstMsg);
        conv.updatedAt = new Date();
        await conv.save();
      } catch (convErr) {
        logger.warn('Failed to persist conversation history:', convErr.message);
      }

      // Log audit
      try {
        await auditService.logEvent({
          userId: req.user._id,
          username: req.user.username,
          action: 'CHAT_QUERY',
          resourceType: 'chat',
          details: {
            query: query.substring(0, 200),
            conversationId: activeConversationId,
            documentCount: docs.length
          },
          status: 'success'
        });
      } catch (auditError) {
        logger.warn('Audit log failed');
      }

      // Return response
      res.status(200).json({
        success: true,
        data: {
          conversationId: activeConversationId,
          query,
          text: response.text,
          response: response.text,
          citations: response.citations || [],
          sources: sources,
          confidence: response.confidence || null,
          timestamp: new Date().toISOString()
        }
      });
    } catch (error) {
      logger.error('Chat query error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to process query',
        error: process.env.NODE_ENV === 'development' ? error.message : 'Internal server error'
      });
    }
  }

  /**
   * @desc    Get conversation history
   * @route   GET /api/chat/history/:conversationId
   * @access  Private
   */
  async getHistory(req, res) {
    try {
      const { conversationId } = req.params;

      const conv = await Conversation.findOne({
        $or: [
          { id: conversationId },
          { _id: mongoose.Types.ObjectId.isValid(conversationId) ? conversationId : null }
        ],
        userId: req.user._id
      });

      res.status(200).json({
        success: true,
        data: {
          conversationId,
          title: conv?.title || 'New Conversation',
          messages: conv ? conv.messages.map(m => ({
            id: m.id,
            role: m.role,
            content: m.content,
            citations: m.citations || [],
            sources: m.sources || [],
            feedback: m.feedback,
            timestamp: m.timestamp
          })) : [],
          createdAt: conv?.createdAt || null,
          updatedAt: conv?.updatedAt || null
        }
      });
    } catch (error) {
      logger.error('Get history error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve conversation history'
      });
    }
  }

  /**
   * @desc    List user conversations
   * @route   GET /api/chat/conversations
   * @access  Private
   */
  async listConversations(req, res) {
    try {
      const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limitNum = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));

      const baseQuery = {
        userId: req.user._id,
        isActive: { $ne: false }
      };

      const [conversations, total] = await Promise.all([
        Conversation.find(baseQuery)
          .sort({ updatedAt: -1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .select({ id: 1, title: 1, createdAt: 1, updatedAt: 1, messages: { $slice: -1 } })
          .lean(),
        Conversation.countDocuments(baseQuery)
      ]);

      res.status(200).json({
        success: true,
        data: {
          conversations: conversations.map(c => ({
            id: c.id,
            _id: c._id,
            title: c.title,
            messages: c.messages || [],
            lastMessage: c.messages && c.messages.length > 0
              ? c.messages[c.messages.length - 1].content?.slice(0, 100)
              : null,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt
          })),
          pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum) || 1
          }
        }
      });
    } catch (error) {
      logger.error('List conversations error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to list conversations'
      });
    }
  }

  /**
   * @desc    Get query suggestions
   * @route   GET /api/chat/suggestions
   * @access  Private
   */
  async getSuggestions(req, res) {
    try {
      const { query, limit = 5 } = req.query;

      if (!query) {
        return res.status(400).json({
          success: false,
          message: 'Query parameter is required'
        });
      }

      let suggestions = [];
      try {
        suggestions = await aiService.getSuggestions(query, req.user._id);
      } catch (err) {
        logger.warn('Suggestions fetch failed:', err.message);
      }

      res.status(200).json({
        success: true,
        data: (suggestions || []).slice(0, parseInt(limit))
      });
    } catch (error) {
      logger.error('Get suggestions error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get suggestions'
      });
    }
  }

  /**
   * @desc    Get response feedback
   * @route   POST /api/chat/feedback
   * @access  Private
   */
  async submitFeedback(req, res) {
    try {
      const { conversationId, messageId, rating, feedback } = req.body;

      if (!conversationId || !messageId || !rating) {
        return res.status(400).json({
          success: false,
          message: 'Conversation ID, message ID, and rating are required'
        });
      }

      try {
        await Conversation.updateOne(
          {
            $or: [
              { id: conversationId },
              { _id: mongoose.Types.ObjectId.isValid(conversationId) ? conversationId : null }
            ],
            'messages.id': messageId
          },
          {
            $set: { 'messages.$.feedback': rating }
          }
        );
      } catch (e) {
        logger.warn('Failed to update feedback on message:', e.message);
      }

      try {
        await auditService.logEvent({
          userId: req.user._id,
          username: req.user.username,
          action: 'CHAT_FEEDBACK',
          resourceType: 'chat',
          details: { conversationId, messageId, rating, feedback },
          status: 'success'
        });
      } catch (auditError) {
        logger.warn('Audit log failed');
      }

      res.status(200).json({
        success: true,
        message: 'Feedback submitted successfully'
      });
    } catch (error) {
      logger.error('Submit feedback error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to submit feedback'
      });
    }
  }

  /**
   * @desc    Clear conversation history
   * @route   DELETE /api/chat/conversations/:conversationId
   * @access  Private
   */
  async clearConversation(req, res) {
    try {
      const { conversationId } = req.params;

      await Conversation.updateOne(
        {
          $or: [
            { id: conversationId },
            { _id: mongoose.Types.ObjectId.isValid(conversationId) ? conversationId : null }
          ],
          userId: req.user._id
        },
        {
          $set: { isActive: false }
        }
      );

      logger.info(`Conversation cleared: ${conversationId} by ${req.user.username}`);

      res.status(200).json({
        success: true,
        message: 'Conversation cleared successfully'
      });
    } catch (error) {
      logger.error('Clear conversation error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to clear conversation'
      });
    }
  }

  /**
   * @desc    Get chat analytics
   * @route   GET /api/chat/analytics
   * @access  Private (Admin)
   */
  async getAnalytics(req, res) {
    try {
      res.status(200).json({
        success: true,
        data: {
          totalQueries: 0,
          averageLatency: 0,
          safetyViolationCount: 0,
          queriesByDepartment: []
        }
      });
    } catch (error) {
      logger.error('Get chat analytics error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve chat analytics'
      });
    }
  }

  /**
   * @desc    Get chat usage statistics
   * @route   GET /api/chat/usage-stats
   * @access  Private (Admin)
   */
  async getUsageStats(req, res) {
    try {
      res.status(200).json({
        success: true,
        data: {
          dailyQueries: [],
          activeUsers: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
        }
      });
    } catch (error) {
      logger.error('Get chat usage stats error:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to retrieve usage stats'
      });
    }
  }
}

module.exports = new ChatController();
