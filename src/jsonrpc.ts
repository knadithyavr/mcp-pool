import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

export type { JSONRPCMessage };
export type RequestId = string | number;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: RequestId;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: '2.0';
  id: RequestId;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export const ErrorCode = {
  MethodNotFound: -32601,
  InternalError: -32603,
  /** Server-defined range: the backing MCP server could not be started or died. */
  ServerUnavailable: -32001,
} as const;

type AnyMessage = Record<string, unknown>;

export function isRequest(m: unknown): m is RpcRequest {
  const o = m as AnyMessage;
  return typeof o?.method === 'string' && o.id !== undefined && o.id !== null;
}

export function isNotification(m: unknown): m is RpcNotification {
  const o = m as AnyMessage;
  return typeof o?.method === 'string' && (o.id === undefined || o.id === null);
}

export function isResponse(m: unknown): m is RpcResponse {
  const o = m as AnyMessage;
  return o?.method === undefined && o?.id !== undefined && ('result' in o || 'error' in o);
}

export function result(id: RequestId, value: Record<string, unknown>): RpcResponse {
  return { jsonrpc: '2.0', id, result: value };
}

export function errorResponse(id: RequestId, code: number, message: string, data?: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

export function asMessage(m: RpcRequest | RpcNotification | RpcResponse): JSONRPCMessage {
  return m as unknown as JSONRPCMessage;
}
