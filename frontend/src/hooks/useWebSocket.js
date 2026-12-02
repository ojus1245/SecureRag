import { useState, useEffect, useCallback, useRef } from 'react';
import { logger } from '../utils/logger';
import { authService } from '../services/authService';
import { eventBus } from '../utils/eventBus';
import { useWebSocketContext } from '../context/WebSocketContext';

export const useWebSocketConnection = (url) => {
  const [connectionStatus, setConnectionStatus] = useState('disconnected');
  const [lastMessage, setLastMessage] = useState(null);
  const wsRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const reconnectAttemptsRef = useRef(0);
  const maxReconnectAttempts = 5;
  const subscribersRef = useRef(new Map());

  const disconnect = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.close();
      wsRef.current = null;
    }
    setConnectionStatus('disconnected');
  }, []);

  const connect = useCallback(() => {
    if (!url) return;
    const token = authService.getToken();
    if (!token) {
      setConnectionStatus('disconnected');
      return;
    }

    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      setConnectionStatus('connecting');
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        logger.info('WebSocket connected to', url);
        setConnectionStatus('connected');
        reconnectAttemptsRef.current = 0;

        try {
          ws.send(JSON.stringify({ type: 'auth', token: authService.getToken() }));
        } catch {
          // ignore
        }

        for (const channel of subscribersRef.current.keys()) {
          try {
            ws.send(JSON.stringify({ type: 'subscribe', channel }));
          } catch {
            // ignore
          }
        }
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          setLastMessage(data);

          if (data.channel && subscribersRef.current.has(data.channel)) {
            const cbs = subscribersRef.current.get(data.channel);
            cbs.forEach(cb => cb(data));
          } else {
            for (const [channel, cbs] of subscribersRef.current.entries()) {
              if (data.conversationId && channel.includes(data.conversationId)) {
                cbs.forEach(cb => cb(data));
              }
            }
          }
        } catch {
          setLastMessage(event.data);
        }
      };

      ws.onclose = (event) => {
        logger.info('WebSocket disconnected');
        wsRef.current = null;
        setConnectionStatus('disconnected');

        if (event && event.code === 4401) return;
        if (!authService.getToken()) return;

        if (reconnectAttemptsRef.current < maxReconnectAttempts) {
          const delay = Math.min(1000 * Math.pow(2, reconnectAttemptsRef.current), 30000);
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectAttemptsRef.current++;
            connect();
          }, delay);
        }
      };

      ws.onerror = (error) => {
        logger.error('WebSocket error:', error);
        setConnectionStatus('error');
      };
    } catch (error) {
      logger.error('WebSocket connection failed:', error);
      setConnectionStatus('error');
    }
  }, [url]);

  useEffect(() => {
    connect();

    const unsubLogin = eventBus.on('auth:login', () => {
      reconnectAttemptsRef.current = 0;
      disconnect();
      connect();
    });
    const unsubToken = eventBus.on('auth:token', () => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'auth', token: authService.getToken() }));
        } catch {
          // ignore
        }
      } else {
        reconnectAttemptsRef.current = 0;
        connect();
      }
    });
    const unsubLogout = eventBus.on('auth:logout', () => {
      disconnect();
    });

    return () => {
      unsubLogin();
      unsubToken();
      unsubLogout();
      disconnect();
    };
  }, [connect, disconnect]);

  const sendMessage = useCallback((message) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      const data = typeof message === 'string' ? message : JSON.stringify(message);
      wsRef.current.send(data);
      return true;
    }
    logger.warn('WebSocket not connected, cannot send message');
    return false;
  }, []);

  const subscribe = useCallback((channel, callback) => {
    if (!subscribersRef.current.has(channel)) {
      subscribersRef.current.set(channel, new Set());
    }
    subscribersRef.current.get(channel).add(callback);

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: 'subscribe', channel }));
      } catch {
        // ignore
      }
    }

    return () => {
      const cbs = subscribersRef.current.get(channel);
      if (cbs) {
        cbs.delete(callback);
        if (cbs.size === 0) {
          subscribersRef.current.delete(channel);
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            try {
              wsRef.current.send(JSON.stringify({ type: 'unsubscribe', channel }));
            } catch {
              // ignore
            }
          }
        }
      }
    };
  }, []);

  return {
    connectionStatus,
    lastMessage,
    sendMessage,
    subscribe,
    connect,
    disconnect
  };
};

export const useWebSocket = (url) => {
  const shared = useWebSocketContext();
  if (shared) return shared;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useWebSocketConnection(url);
};

export default useWebSocket;
