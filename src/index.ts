#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const STRAVA_API_BASE_URL = "https://www.strava.com/api/v3";
const STRAVA_OAUTH_BASE_URL = "https://www.strava.com/oauth";

type RefreshTokenResponse = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  expires_in: number;
  token_type: string;
};

function getResponseErrorMessage(data: unknown, fallback: string): string {
  if (typeof data === "object" && data !== null && "message" in data) {
    const message = (data as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) {
      return message;
    }
  }

  return fallback;
}

class StravaApiClient {
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private accessToken?: string;
  private refreshToken?: string;
  private expiresAt?: number;

  constructor() {
    this.clientId = process.env.STRAVA_CLIENT_ID;
    this.clientSecret = process.env.STRAVA_CLIENT_SECRET;
    this.accessToken = process.env.STRAVA_ACCESS_TOKEN;
    this.refreshToken = process.env.STRAVA_REFRESH_TOKEN;
    const parsedExpiresAt = process.env.STRAVA_EXPIRES_AT ? Number(process.env.STRAVA_EXPIRES_AT) : undefined;
    this.expiresAt = Number.isFinite(parsedExpiresAt) ? parsedExpiresAt : undefined;
  }

  getAuthorizeUrl(redirectUri: string, scope: string, state?: string): string {
    if (!this.clientId) {
      throw new Error("STRAVA_CLIENT_ID is required to build an authorization URL.");
    }

    const authorizeUrl = new URL(`${STRAVA_OAUTH_BASE_URL}/authorize`);
    authorizeUrl.searchParams.set("client_id", this.clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("approval_prompt", "auto");
    authorizeUrl.searchParams.set("scope", scope);
    if (state) {
      authorizeUrl.searchParams.set("state", state);
    }

    return authorizeUrl.toString();
  }

  private isAccessTokenUsable(): boolean {
    if (!this.accessToken) {
      return false;
    }
    if (!this.expiresAt) {
      return true;
    }
    return this.expiresAt > Math.floor(Date.now() / 1000) + 120;
  }

  private async refreshAccessToken(): Promise<void> {
    if (!this.clientId || !this.clientSecret || !this.refreshToken) {
      throw new Error(
        "Cannot refresh token. STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, and STRAVA_REFRESH_TOKEN must be set."
      );
    }

    const body = new URLSearchParams();
    body.set("client_id", this.clientId);
    body.set("client_secret", this.clientSecret);
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", this.refreshToken);

    const response = await fetch(`${STRAVA_OAUTH_BASE_URL}/token`, {
      method: "POST",
      body
    });

    const data = (await response.json()) as RefreshTokenResponse | { message?: string };
    if (!response.ok) {
      const errorMessage = "message" in data && data.message ? data.message : "Unknown Strava refresh token error";
      throw new Error(`Strava token refresh failed: ${errorMessage}`);
    }

    const refreshData = data as RefreshTokenResponse;
    this.accessToken = refreshData.access_token;
    this.refreshToken = refreshData.refresh_token;
    this.expiresAt = refreshData.expires_at;
  }

  private async getValidAccessToken(): Promise<string> {
    if (this.isAccessTokenUsable()) {
      return this.accessToken as string;
    }
    await this.refreshAccessToken();
    return this.accessToken as string;
  }

  async get<T>(
    path: string,
    queryParams?: Record<string, string | number | boolean | undefined>,
    hasRetried = false
  ): Promise<T> {
    const url = new URL(`${STRAVA_API_BASE_URL}${path}`);
    if (queryParams) {
      for (const [key, value] of Object.entries(queryParams)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const token = await this.getValidAccessToken();
    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${token}`
      }
    });

    if (response.status === 401 && this.refreshToken && !hasRetried) {
      await this.refreshAccessToken();
      return this.get<T>(path, queryParams, true);
    }

    const data: unknown = await response.json();
    if (!response.ok) {
      const errorMessage = getResponseErrorMessage(data, `HTTP ${response.status}`);
      throw new Error(`Strava API request failed: ${errorMessage}`);
    }

    return data as T;
  }
}

const authorizeUrlInputSchema = z.object({
  redirect_uri: z.string().url(),
  scope: z.string().default("read,activity:read"),
  state: z.string().optional()
});

const listActivitiesInputSchema = z.object({
  before: z.number().int().positive().optional(),
  after: z.number().int().positive().optional(),
  page: z.number().int().positive().optional(),
  per_page: z.number().int().positive().max(200).optional()
});

const getActivityInputSchema = z.object({
  activity_id: z.number().int().positive()
});

const getActivityStreamsInputSchema = z.object({
  activity_id: z.number().int().positive(),
  keys: z.array(z.string()).default(["time", "distance", "latlng", "heartrate", "velocity_smooth"]),
  key_by_type: z.boolean().default(true),
  resolution: z.enum(["low", "medium", "high"]).default("medium"),
  series_type: z.enum(["time", "distance"]).default("time")
});

const server = new Server(
  {
    name: "strava-mcp",
    version: "0.1.0"
  },
  {
    capabilities: {
      tools: {}
    }
  }
);

const stravaClient = new StravaApiClient();

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "strava_get_authorize_url",
        description: "Generate a Strava OAuth authorization URL for initial user consent.",
        inputSchema: {
          type: "object",
          properties: {
            redirect_uri: { type: "string", format: "uri" },
            scope: { type: "string", default: "read,activity:read" },
            state: { type: "string" }
          },
          required: ["redirect_uri"]
        }
      },
      {
        name: "strava_check_connection",
        description: "Check authentication by retrieving the authenticated athlete profile.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "strava_get_athlete",
        description: "Get the authenticated athlete profile from Strava.",
        inputSchema: { type: "object", properties: {} }
      },
      {
        name: "strava_list_activities",
        description: "List recent athlete activities using Strava pagination.",
        inputSchema: {
          type: "object",
          properties: {
            before: { type: "number", description: "Unix timestamp (seconds)." },
            after: { type: "number", description: "Unix timestamp (seconds)." },
            page: { type: "number", minimum: 1 },
            per_page: { type: "number", minimum: 1, maximum: 200 }
          }
        }
      },
      {
        name: "strava_get_activity",
        description: "Get detailed information for a specific activity ID.",
        inputSchema: {
          type: "object",
          properties: {
            activity_id: { type: "number" }
          },
          required: ["activity_id"]
        }
      },
      {
        name: "strava_get_activity_streams",
        description: "Get detailed stream data for a specific activity.",
        inputSchema: {
          type: "object",
          properties: {
            activity_id: { type: "number" },
            keys: { type: "array", items: { type: "string" } },
            key_by_type: { type: "boolean", default: true },
            resolution: { type: "string", enum: ["low", "medium", "high"], default: "medium" },
            series_type: { type: "string", enum: ["time", "distance"], default: "time" }
          },
          required: ["activity_id"]
        }
      }
    ]
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  try {
    switch (request.params.name) {
      case "strava_get_authorize_url": {
        const args = authorizeUrlInputSchema.parse(request.params.arguments ?? {});
        const authorizeUrl = stravaClient.getAuthorizeUrl(args.redirect_uri, args.scope, args.state);
        return {
          content: [{ type: "text", text: authorizeUrl }]
        };
      }
      case "strava_check_connection":
      case "strava_get_athlete": {
        const athlete = await stravaClient.get("/athlete");
        return {
          content: [{ type: "text", text: JSON.stringify(athlete, null, 2) }]
        };
      }
      case "strava_list_activities": {
        const args = listActivitiesInputSchema.parse(request.params.arguments ?? {});
        const activities = await stravaClient.get("/athlete/activities", args);
        return {
          content: [{ type: "text", text: JSON.stringify(activities, null, 2) }]
        };
      }
      case "strava_get_activity": {
        const args = getActivityInputSchema.parse(request.params.arguments ?? {});
        const activity = await stravaClient.get(`/activities/${args.activity_id}`);
        return {
          content: [{ type: "text", text: JSON.stringify(activity, null, 2) }]
        };
      }
      case "strava_get_activity_streams": {
        const args = getActivityStreamsInputSchema.parse(request.params.arguments ?? {});
        const streams = await stravaClient.get(`/activities/${args.activity_id}/streams`, {
          keys: args.keys.join(","),
          key_by_type: args.key_by_type,
          resolution: args.resolution,
          series_type: args.series_type
        });
        return {
          content: [{ type: "text", text: JSON.stringify(streams, null, 2) }]
        };
      }
      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
          isError: true
        };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected error";
    return {
      content: [{ type: "text", text: message }],
      isError: true
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
