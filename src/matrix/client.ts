import type {
  JoinedMembersResponse,
  JoinedRoomsResponse,
  JoinResponse,
  MatrixClient,
  MatrixEvent,
  MessageContent,
  MessagesOptions,
  MessagesResponse,
  SendResponse,
  SyncOptions,
  SyncResponse,
  WhoamiResponse,
} from "./types.js";

const CLIENT_API_BASE = "/_matrix/client/v3";
const UNKNOWN_ERRCODE = "M_UNKNOWN";

export interface MatrixClientOptions {
  homeserverUrl: string;
  accessToken: string;
  fetch?: typeof fetch;
}

export class MatrixError extends Error {
  readonly status: number;
  readonly errcode: string;
  readonly unauthorized: boolean;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, errcode: string, retryAfterMs?: number) {
    super(message);
    this.name = "MatrixError";
    this.status = status;
    this.errcode = errcode;
    this.unauthorized = status === 401;
    this.retryAfterMs = retryAfterMs;
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT";
  query?: URLSearchParams;
  body?: unknown;
}

/**
 * Create a small Matrix Client-Server API v3 client.
 *
 * Aborted requests reject with MatrixError (status 0, errcode "ABORTED").
 * Network failures likewise use status 0 and errcode "NETWORK_ERROR".
 */
export function createMatrixClient(options: MatrixClientOptions): MatrixClient {
  const baseUrl = `${options.homeserverUrl.replace(/\/+$/, "")}${CLIENT_API_BASE}`;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const accessToken = options.accessToken;

  const redact = (value: string): string => {
    let result = value;
    if (accessToken.length > 0) {
      result = result.split(accessToken).join("[redacted]");
      const encodedToken = encodeURIComponent(accessToken);
      if (encodedToken !== accessToken) {
        result = result.split(encodedToken).join("[redacted]");
      }
    }
    return result;
  };

  const abortedError = (): MatrixError =>
    new MatrixError("Matrix request aborted (ABORTED)", 0, "ABORTED");

  const networkError = (error: unknown): MatrixError => {
    const code = findErrorCode(error);
    const detail = code ? `${describeNetworkCode(code)} (${code})` : "connection failed";
    return new MatrixError(
      redact(`Homeserver not reachable: ${detail} (NETWORK_ERROR)`),
      0,
      "NETWORK_ERROR",
    );
  };

  const translateFetchFailure = (error: unknown, signal?: AbortSignal): MatrixError => {
    if (signal?.aborted || isNamedError(error, "AbortError")) {
      return abortedError();
    }
    return networkError(error);
  };

  const request = async <T>(
    path: string,
    requestOptions: RequestOptions = {},
    signal?: AbortSignal,
  ): Promise<T> => {
    const query = requestOptions.query?.toString();
    const url = `${baseUrl}${path}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
    };
    if (requestOptions.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: requestOptions.method ?? "GET",
        headers,
        body:
          requestOptions.body === undefined
            ? undefined
            : JSON.stringify(requestOptions.body),
        signal,
      });
    } catch (error) {
      throw translateFetchFailure(error, signal);
    }

    let responseText: string;
    try {
      responseText = await response.text();
    } catch (error) {
      throw translateFetchFailure(error, signal);
    }

    let body: unknown;
    let validJson = true;
    if (responseText.trim().length > 0) {
      try {
        body = JSON.parse(responseText) as unknown;
      } catch {
        validJson = false;
      }
    } else {
      validJson = false;
    }

    if (!response.ok) {
      const errcode = readErrorCode(body);
      const serverMessage = readErrorMessage(body);
      const responseDetail = serverMessage ?? (validJson ? "" : responseText);
      const detail = singleLine(redact(responseDetail));
      const safeErrcode = redact(errcode);
      const suffix = detail ? `: ${detail}` : "";
      throw new MatrixError(
        `Matrix request failed: HTTP ${response.status} ${safeErrcode}${suffix}`,
        response.status,
        safeErrcode,
        readRetryAfterMs(response, body),
      );
    }

    if (!validJson) {
      throw new MatrixError(
        `Matrix request returned invalid JSON: HTTP ${response.status} ${UNKNOWN_ERRCODE}`,
        response.status,
        UNKNOWN_ERRCODE,
      );
    }

    return body as T;
  };

  const encode = (value: string): string =>
    // encodeURIComponent leaves "!" untouched, although room IDs use it extensively.
    encodeURIComponent(value).replace(/!/g, "%21");

  return {
    whoami: (signal) => request<WhoamiResponse>("/account/whoami", {}, signal),

    joinedRooms: (signal) => request<JoinedRoomsResponse>("/joined_rooms", {}, signal),

    roomState: async (roomId, type, stateKey = "", signal) => {
      try {
        return await request<Record<string, unknown>>(
          `/rooms/${encode(roomId)}/state/${encode(type)}/${encode(stateKey)}`,
          {},
          signal,
        );
      } catch (error) {
        if (
          error instanceof MatrixError &&
          error.status === 404 &&
          error.errcode === "M_NOT_FOUND"
        ) {
          return null;
        }
        throw error;
      }
    },

    joinedMembers: (roomId, signal) =>
      request<JoinedMembersResponse>(`/rooms/${encode(roomId)}/joined_members`, {}, signal),

    messages: (roomId, messageOptions = {}, signal) => {
      const query = new URLSearchParams();
      if (messageOptions.from !== undefined) {
        query.set("from", messageOptions.from);
      }
      if (messageOptions.limit !== undefined) {
        query.set("limit", String(messageOptions.limit));
      }
      query.set("dir", messageOptions.dir ?? "b");
      return request<MessagesResponse>(
        `/rooms/${encode(roomId)}/messages`,
        { query },
        signal,
      );
    },

    getEvent: (roomId, eventId, signal) =>
      request<MatrixEvent>(
        `/rooms/${encode(roomId)}/event/${encode(eventId)}`,
        {},
        signal,
      ),

    sendMessage: (roomId, content, signal) => {
      const txnId = crypto.randomUUID();
      return request<SendResponse>(
        `/rooms/${encode(roomId)}/send/m.room.message/${encode(txnId)}`,
        { method: "PUT", body: content },
        signal,
      );
    },

    join: (roomIdOrAlias, signal) =>
      request<JoinResponse>(`/join/${encode(roomIdOrAlias)}`, {
        method: "POST",
        body: {},
      }, signal),

    sync: (syncOptions = {}, signal) => {
      const query = new URLSearchParams();
      if (syncOptions.since !== undefined) {
        query.set("since", syncOptions.since);
      }
      if (syncOptions.timeout !== undefined) {
        query.set("timeout", String(syncOptions.timeout));
      }
      if (syncOptions.filter !== undefined) {
        query.set("filter", JSON.stringify(syncOptions.filter));
      }
      return request<SyncResponse>("/sync", { query }, signal);
    },
  };
}

function readErrorCode(body: unknown): string {
  if (typeof body === "object" && body !== null && "errcode" in body) {
    const errcode = (body as { errcode?: unknown }).errcode;
    if (typeof errcode === "string" && errcode.length > 0) {
      return errcode;
    }
  }
  return UNKNOWN_ERRCODE;
}

function readErrorMessage(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body) {
    const message = (body as { error?: unknown }).error;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }
  return undefined;
}

function readRetryAfterMs(response: Response, body: unknown): number | undefined {
  if (response.status !== 429) {
    return undefined;
  }

  if (typeof body === "object" && body !== null && "retry_after_ms" in body) {
    const retryAfterMs = (body as { retry_after_ms?: unknown }).retry_after_ms;
    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return retryAfterMs;
    }
  }

  const header = response.headers.get("Retry-After")?.trim();
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  const retryAfterMs = seconds * 1000;
  return Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(retryAfterMs)
    ? retryAfterMs
    : undefined;
}

function singleLine(value: string): string | undefined {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.slice(0, 300);
}

function isNamedError(error: unknown, name: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === name
  );
}

function findErrorCode(error: unknown): string | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let index = 0; index < pending.length && index < 32; index += 1) {
    const current = pending[index];
    if (typeof current !== "object" || current === null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if ("code" in current) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) {
        return code;
      }
    }
    if ("cause" in current) {
      pending.push((current as { cause?: unknown }).cause);
    }
    if ("errors" in current) {
      const errors = (current as { errors?: unknown }).errors;
      if (Array.isArray(errors)) {
        pending.push(...errors);
      }
    }
  }
  return undefined;
}

function describeNetworkCode(code: string): string {
  switch (code) {
    case "ECONNREFUSED":
      return "connection refused";
    case "ECONNRESET":
      return "connection reset";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "DNS lookup failed";
    case "UND_ERR_SOCKET":
      return "socket closed";
    case "ETIMEDOUT":
      return "connection timed out";
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT":
      return "TLS certificate error";
    default:
      if (code.includes("CERT") || code.includes("TLS") || code.includes("SSL")) {
        return "TLS certificate error";
      }
      return "connection failed";
  }
}
