import type { AuthMethod, ConnectionConfig } from './types';
import { connectionIdFromName } from './util';

const AUTH_METHODS: readonly AuthMethod[] = ['password', 'privateKey', 'agent'];

export interface ParsedConnections {
  connections: ConnectionConfig[];
  /** One message per entry that had to be ignored. */
  problems: string[];
}

/** Validates the raw `sftpEsy.connections` setting. Invalid entries are skipped, not fatal. */
export function parseConnections(raw: unknown): ParsedConnections {
  const connections: ConnectionConfig[] = [];
  const problems: string[] = [];
  if (raw === undefined || raw === null) {
    return { connections, problems };
  }
  if (!Array.isArray(raw)) {
    return { connections, problems: ['sftpEsy.connections must be a list'] };
  }

  const seen = new Set<string>();
  raw.forEach((item: unknown, index) => {
    const label = `Connection #${index + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      problems.push(`${label} is not an object`);
      return;
    }
    const entry = item as Record<string, unknown>;
    const name = text(entry.name);
    const host = text(entry.host);
    const username = text(entry.username);
    if (!name || !host || !username) {
      problems.push(`${label}${name ? ` ("${name}")` : ''} needs a name, a host and a username`);
      return;
    }
    const port = entry.port === undefined || entry.port === null ? 22 : Number(entry.port);
    if (!isValidPort(port)) {
      problems.push(`"${name}" has an invalid port`);
      return;
    }
    const privateKeyPath = text(entry.privateKeyPath);
    const authMethod = entry.authMethod === undefined ? (privateKeyPath ? 'privateKey' : 'password') : entry.authMethod;
    if (!AUTH_METHODS.includes(authMethod as AuthMethod)) {
      problems.push(`"${name}" has an unknown authMethod (use password, privateKey or agent)`);
      return;
    }
    const id = connectionIdFromName(name);
    if (seen.has(id)) {
      problems.push(`"${name}" is ignored because another connection has the same name`);
      return;
    }
    seen.add(id);
    connections.push({
      id,
      name,
      host,
      port,
      username,
      authMethod: authMethod as AuthMethod,
      privateKeyPath: privateKeyPath || undefined,
      agent: text(entry.agent) || undefined,
      remotePath: text(entry.remotePath) || undefined,
    });
  });
  return { connections, problems };
}

/** The form a connection takes in settings: no derived id, no empty or default values. */
export function serializeConnection(config: Omit<ConnectionConfig, 'id'>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: config.name,
    host: config.host,
  };
  if (config.port !== 22) {
    out.port = config.port;
  }
  out.username = config.username;
  out.authMethod = config.authMethod;
  if (config.authMethod === 'privateKey' && config.privateKeyPath) {
    out.privateKeyPath = config.privateKeyPath;
  }
  if (config.authMethod === 'agent' && config.agent) {
    out.agent = config.agent;
  }
  if (config.remotePath) {
    out.remotePath = config.remotePath;
  }
  return out;
}

export interface HostInput {
  host: string;
  port?: number;
  username?: string;
  remotePath?: string;
}

/**
 * Parses what people paste into a "host" box: `example.com`, `host:2222`,
 * `user@host`, `user@host:/var/www`, `sftp://user@host:2222/path`, `[::1]:22`.
 * A password embedded in a URL is deliberately dropped. Returns `undefined`
 * when no usable host can be found.
 */
export function parseHostInput(input: string): HostInput | undefined {
  let rest = input.trim();
  const result: HostInput = { host: '' };

  const scheme = /^(?:sftp|ssh):\/\//i.exec(rest);
  if (scheme) {
    rest = rest.slice(scheme[0].length);
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      const path = rest.slice(slash);
      rest = rest.slice(0, slash);
      if (path.length > 1) {
        result.remotePath = decode(path);
      }
    }
  }

  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    const userInfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
    const colon = userInfo.indexOf(':');
    const username = decode(colon >= 0 ? userInfo.slice(0, colon) : userInfo);
    if (username) {
      result.username = username;
    }
  }

  let suffix: string | undefined;
  const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(rest);
  const firstColon = rest.indexOf(':');
  if (bracketed) {
    result.host = bracketed[1];
    suffix = bracketed[2];
  } else if (firstColon >= 0 && firstColon === rest.lastIndexOf(':')) {
    result.host = rest.slice(0, firstColon);
    suffix = rest.slice(firstColon + 1);
  } else {
    // No colon, or several: a plain name or a bare IPv6 address.
    result.host = rest;
  }

  if (suffix !== undefined && suffix !== '') {
    if (/^\d+$/.test(suffix)) {
      const port = Number(suffix);
      if (!isValidPort(port)) {
        return undefined;
      }
      result.port = port;
    } else if (/^[/~]/.test(suffix)) {
      result.remotePath ??= suffix;
    } else {
      return undefined;
    }
  }

  if (!result.host || /[\s/\\@]/.test(result.host)) {
    return undefined;
  }
  return result;
}

export function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
