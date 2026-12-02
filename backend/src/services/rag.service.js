const Document = require('../models/Document');
const DocumentACL = require('../models/DocumentACL');
const crypto = require('crypto');
const aiClient = require('../utils/aiClient');
const config = require('../config/config');
const logger = require('../utils/logger');
const accessPolicy = require('../utils/accessPolicy');
const { logAuditEvent } = require('../middleware/auditLogger');

const INDEX_VERSION = '2';

class RAGService {
  constructor() {
    this.aiServiceUrl = config.aiService.url;
    this.retrievalTimeout = 60000;
    this.maxRetries = 3;
  }

  /**
   * Add document to RAG system
   */
  async addDocument(document) {
    try {
      const response = await aiClient.post(
        `${this.aiServiceUrl}/rag/documents`,
        {
          documentId: document._id,
          vectorId: document.vectorId,
          encryptedEmbedding: document.encryptedEmbedding,
          embeddingKeyId: document.embeddingKeyId,
          content: document.content,           // ✅ FIX: send raw content
          metadata: {
            title: document.title,
            department: document.department,
            classification: document.classification,
            owner: document.owner,
            tags: document.tags
          }
        },
        {
          timeout: this.retrievalTimeout,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      logger.info(`Document added to RAG: ${document._id}`);
      return response.data;
    } catch (error) {
      logger.error('Add document to RAG error:', error);
      throw new Error('Failed to add document to RAG system');
    }
  }

  /**
   * Update document in RAG system
   */
  async updateDocument(document) {
    try {
      const response = await aiClient.put(
        `${this.aiServiceUrl}/rag/documents/${document._id}`,
        {
          vectorId: document.vectorId,
          encryptedEmbedding: document.encryptedEmbedding,
          embeddingKeyId: document.embeddingKeyId,
          content: document.content,           // ✅ FIX: send content too
          metadata: {
            title: document.title,
            department: document.department,
            classification: document.classification,
            tags: document.tags
          }
        },
        {
          timeout: this.retrievalTimeout,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      logger.info(`Document updated in RAG: ${document._id}`);
      return response.data;
    } catch (error) {
      logger.error('Update document in RAG error:', error);
      throw new Error('Failed to update document in RAG system');
    }
  }

  /**
   * Delete document from RAG system
   */
  async deleteDocument(documentId) {
    try {
      const response = await aiClient.delete(
        `${this.aiServiceUrl}/rag/documents/${documentId}`,
        {
          timeout: this.retrievalTimeout
        }
      );

      logger.info(`Document deleted from RAG: ${documentId}`);
      return response.data;
    } catch (error) {
      logger.error('Delete document from RAG error:', error);
      throw new Error('Failed to delete document from RAG system');
    }
  }

  computeIndexHash(doc) {
    const tags = Array.isArray(doc.tags) ? doc.tags.map(String).join(',') : String(doc.tags || '');
    const parts = [
      `v:${INDEX_VERSION}`,
      doc.content || '',
      doc.title || '',
      doc.department || '',
      doc.classification || '',
      tags
    ];
    return crypto.createHash('sha256').update(parts.join('\x1f'), 'utf8').digest('hex');
  }

  /**
   * Retrieve relevant documents for query
   */
  async retrieveRelevantDocuments(query, userId, maxResults = 5, specificDocumentId = null) {
    try {
      // Get user's accessible documents
      let accessibleDocuments = await this.getAccessibleDocuments(userId);

      // If specific document was requested (e.g. Chat with Document), restrict strictly to that document
      if (specificDocumentId) {
        accessibleDocuments = accessibleDocuments.filter(
          doc => doc._id.toString() === specificDocumentId.toString()
        );
      }

      if (accessibleDocuments.length === 0) {
        return {
          documents: [],
          totalRetrieved: 0
        };
      }

      const targetIds = accessibleDocuments.map(doc => doc._id.toString());
      const allowedIdSet = new Set(targetIds);
      const docById = new Map(accessibleDocuments.map(doc => [doc._id.toString(), doc]));

      // P2: send only document IDs and index hashes (no full document content)
      const candidateList = accessibleDocuments.map(doc => ({
        id: doc._id.toString(),
        documentId: doc._id.toString(),
        indexHash: this.computeIndexHash(doc)
      }));

      const response = await aiClient.post(
        `${this.aiServiceUrl}/rag/retrieve`,
        {
          query,
          document_ids: targetIds,
          documentIds: targetIds,
          candidates: candidateList,
          maxResults,
          userId: userId.toString()
        },
        {
          timeout: this.retrievalTimeout,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      // P3: trigger background indexing for any documents AI service flagged as needsIndexing
      const needsIndexing = Array.isArray(response.data?.needsIndexing) ? response.data.needsIndexing : [];
      if (needsIndexing.length > 0) {
        const docsToIndex = needsIndexing
          .filter(id => allowedIdSet.has(String(id)))
          .map(id => docById.get(String(id)))
          .filter(Boolean);
        if (docsToIndex.length > 0) {
          setImmediate(async () => {
            for (const doc of docsToIndex) {
              try {
                await this.addDocument(doc);
                await Document.updateOne(
                  { _id: doc._id },
                  { $set: { indexStatus: 'indexed', indexError: null, indexedAt: new Date() } }
                ).catch(() => {});
              } catch (err) {
                logger.warn(`Background re-index failed for ${doc._id}: ${err.message}`);
              }
            }
          });
        }
      }

      // Recheck returned IDs strictly against allowedIdSet
      const safeRawDocs = (response.data?.documents || []).filter(
        d => allowedIdSet.has(String(d.documentId || d.document_id || ''))
      );

      // Process retrieved chunks (batch load metadata; keep chunk content for LLM)
      let retrievedDocuments = await this.processRetrievedDocuments(safeRawDocs, userId);

      // P2: if Pinecone returned nothing, fall back to MongoDB text index with access filter
      if (retrievedDocuments.length === 0) {
        retrievedDocuments = await this.mongoTextFallback(query, targetIds, maxResults);
      }

      return {
        documents: retrievedDocuments,
        totalRetrieved: retrievedDocuments.length,
        retrievalTime: response.data?.retrievalTime
      };
    } catch (error) {
      logger.error('Retrieve relevant documents error:', error);
      throw new Error('Failed to retrieve relevant documents');
    }
  }

  async mongoTextFallback(query, allowedIds, maxResults = 5) {
    try {
      const docs = await Document.find({
        _id: { $in: allowedIds },
        status: 'published',
        $text: { $search: query }
      })
        .select('_id title content classification department tags owner vectorId metadata')
        .populate('owner', 'username fullName')
        .limit(maxResults)
        .lean();

      return docs.map(d => ({
        _id: d._id,
        title: d.title,
        content: (d.content || '').slice(0, 1600),
        classification: d.classification,
        department: d.department,
        tags: d.tags,
        relevanceScore: 0.5,
        owner: d.owner,
        vectorId: d.vectorId,
        metadata: d.metadata
      }));
    } catch (err) {
      logger.warn('Mongo text fallback failed:', err.message);
      return [];
    }
  }

  /**
   * Get accessible documents for user (unified accessPolicy)
   */
  async getAccessibleDocuments(userId) {
    try {
      const user = await require('../models/User').findById(userId)
        .populate('role')
        .select('department securityClearance role');

      if (!user) {
        return [];
      }

      const aclDocumentIds = accessPolicy.isAdmin(user)
        ? []
        : await accessPolicy.getActiveAclDocumentIds(userId);
      const accessFilter = accessPolicy.buildAccessFilter(user, aclDocumentIds);

      const filter = {
        status: 'published',
        ...accessFilter
      };

      const documents = await Document.find(filter)
        .select('_id title content classification department tags')
        .limit(1000)
        .lean();

      return documents;
    } catch (error) {
      logger.error('Get accessible documents error:', error);
      throw error;
    }
  }

  /**
   * Process retrieved chunks with a single batched Mongo query
   */
  async processRetrievedDocuments(retrievedDocs, userId) {
    try {
      const processedDocs = [];

      if (!retrievedDocs || !Array.isArray(retrievedDocs) || retrievedDocs.length === 0) {
        return processedDocs;
      }

      const uniqueIds = [...new Set(retrievedDocs.map(d => String(d.documentId || d.document_id || '')).filter(Boolean))];
      const fullDocs = await Document.find({ _id: { $in: uniqueIds } })
        .populate('owner', 'username fullName')
        .select('_id title classification department tags owner vectorId metadata content')
        .lean();

      const docMap = new Map(fullDocs.map(d => [d._id.toString(), d]));

      for (const chunk of retrievedDocs) {
        const docId = String(chunk.documentId || chunk.document_id || '');
        const fullDoc = docMap.get(docId);
        if (!fullDoc) continue;

        // P8: pass the matched chunk text (not the whole document) to the LLM
        const chunkText = chunk.content || chunk.snippet || fullDoc.content || '';
        processedDocs.push({
          _id: fullDoc._id,
          title: fullDoc.title,
          content: chunkText,
          chunkIndex: chunk.chunkIndex ?? 0,
          classification: fullDoc.classification,
          department: fullDoc.department,
          tags: fullDoc.tags,
          relevanceScore: chunk.score || chunk.relevanceScore || 0.5,
          owner: fullDoc.owner,
          vectorId: fullDoc.vectorId,
          metadata: fullDoc.metadata
        });
      }

      processedDocs.sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0));
      return processedDocs;
    } catch (error) {
      logger.error('Process retrieved documents error:', error);
      throw error;
    }
  }

  /**
   * Generate RAG response
   */
  async generateRAGResponse(query, documents, options = {}) {
    try {
      const response = await aiClient.post(
        `${this.aiServiceUrl}/rag/generate`,
        {
          query,
          documents: documents.map(doc => ({
            id: doc._id,
            title: doc.title,
            content: doc.content,            // Now populated
            relevanceScore: doc.relevanceScore
          })),
          options: {
            maxTokens: options.maxTokens || 500,
            temperature: options.temperature || 0.7,
            includeCitations: options.includeCitations !== false
          }
        },
        {
          timeout: 60000,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      );

      return {
        text: response.data.text,
        citations: response.data.citations || [],
        confidence: response.data.confidence,
        model: response.data.model,
        usage: response.data.usage
      };
    } catch (error) {
      logger.error('Generate RAG response error:', error);
      throw new Error('Failed to generate RAG response');
    }
  }

  /**
   * Check RAG system health
   */
  async checkHealth() {
    try {
      const response = await aiClient.get(
        `${this.aiServiceUrl}/health`,
        { timeout: 5000 }
      );

      return {
        status: 'healthy',
        latency: response.headers['x-response-time'] || null,
        details: response.data
      };
    } catch (error) {
      logger.error('RAG health check error:', error);
      return {
        status: 'unhealthy',
        error: error.message
      };
    }
  }

  /**
   * Batch add documents to RAG
   */
  async batchAddDocuments(documents) {
    try {
      const results = [];

      for (const document of documents) {
        try {
          const result = await this.addDocument(document);
          results.push({
            documentId: document._id,
            success: true,
            result
          });
        } catch (error) {
          results.push({
            documentId: document._id,
            success: false,
            error: error.message
          });
        }
      }

      return results;
    } catch (error) {
      logger.error('Batch add documents error:', error);
      throw error;
    }
  }

  /**
   * Get retrieval statistics
   */
  async getRetrievalStats(userId) {
    try {
      return {
        totalRetrievals: 0,
        averageResponseTime: 0,
        averageRelevanceScore: 0,
        topQueries: []
      };
    } catch (error) {
      logger.error('Get retrieval stats error:', error);
      throw error;
    }
  }
}

module.exports = new RAGService();