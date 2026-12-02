import React, { createContext, useContext } from 'react';
import { useWebSocketConnection } from '../hooks/useWebSocket';
import { getWebSocketUrl } from '../constants/api';

const WebSocketContext = createContext(null);

export const WebSocketProvider = ({ children }) => {
  const wsUrl = getWebSocketUrl();
  const ws = useWebSocketConnection(wsUrl);
  return (
    <WebSocketContext.Provider value={ws}>
      {children}
    </WebSocketContext.Provider>
  );
};

export const useWebSocketContext = () => useContext(WebSocketContext);
