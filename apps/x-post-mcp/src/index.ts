import { serve } from "@hono/node-server";
import { createMcpHonoApp } from "@modelcontextprotocol/hono";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const port = Number.parseInt(process.env.PORT ?? "8790", 10);
const gatewayUrl = process.env.FX_GATEWAY_URL ?? "http://fxtwitter-gateway:8789";
const gatewayApiKey = required("FX_GATEWAY_API_KEY");
const mcpApiKey = required("MCP_API_KEY");
const allowedHosts = (process.env.MCP_ALLOWED_HOSTS ?? "localhost,127.0.0.1").split(",").map((value) => value.trim()).filter(Boolean);
const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
const snapshotTtlMs = 15 * 60_000;
const maxReplySnapshots = 200;
const comparisonSnapshotTtlMs = 15 * 60_000;
const maxComparisonSnapshots = 20;
const maxComparisonAccountsPerSide = 5_000;
const maxXImagesPerRequest = 4;
const maxXImageBytes = 8 * 1024 * 1024;
const snapshots = new Map<string, ReplySnapshot>();
const followingComparisons = new Map<string, FollowingComparisonSnapshot>();
const mutualConnectionSnapshots = new Map<string, MutualConnectionSnapshot>();
const noteTweetSearchLimitation = "FxTwitter /2/search can omit Note Tweet / long-form posts even when direct status lookup succeeds. If a status URL or ID is known, use read_x_post.";

type Raw = Record<string, unknown>;
type NormalizedPost = ReturnType<typeof normalizePost>;
type NormalizedUser = ReturnType<typeof normalizeUser>;
type RelationshipListItem = ReturnType<typeof relationshipListItem>;
type FollowingComparisonSubject = {
  requestedUsernameOrId: string;
  handle: string;
  userId: string | null;
  username: string | null;
  name: string | null;
  reportedFollowing: number | null;
  nextCursor: string | null;
  isComplete: boolean;
  safetyCapReached: boolean;
  pagesFetched: number;
  accountsScanned: number;
  accounts: Map<string, RelationshipListItem>;
};
type FollowingComparisonSnapshot = {
  createdAt: number;
  updatedAt: number;
  a: FollowingComparisonSubject;
  b: FollowingComparisonSubject;
};
type MutualConnectionList = {
  relationship: "followers" | "following";
  reportedCount: number | null;
  nextCursor: string | null;
  isComplete: boolean;
  safetyCapReached: boolean;
  pagesFetched: number;
  accountsScanned: number;
  accounts: Map<string, RelationshipListItem>;
};
type MutualConnectionSnapshot = {
  createdAt: number;
  updatedAt: number;
  requestedUsernameOrId: string;
  handle: string;
  user: NormalizedUser;
  followers: MutualConnectionList;
  following: MutualConnectionList;
};
type ReplySnapshot = {
  createdAt: number;
  postId: string;
  ranking: "likes" | "recency";
  replies: NormalizedPost[];
  nextCursor: string | null;
  reportedReplyCount: number | null;
};

class FxGatewayError extends Error {
  constructor(public readonly status: number, public readonly payload: unknown) {
    super(`FxTwitter gateway returned ${status}: ${JSON.stringify(payload)}`);
  }
}
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

function authenticateMcp(request: Request) {
  return request.headers.get("authorization") === `Bearer ${mcpApiKey}`;
}

function result(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function imageResult(data: Record<string, unknown>, images: Array<{ data: string; mimeType: string }>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
    ],
    structuredContent: data,
  };
}

function safeObject(value: unknown): Raw {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function list(value: unknown) {
  return Array.isArray(value) ? value : [];
}

function extractStatusId(urlOrId: string) {
  const direct = urlOrId.trim();
  if (/^\d+$/.test(direct)) return direct;
  const match = direct.match(/(?:status|statuses)\/(\d+)/i);
  if (!match) throw new Error("Provide an X post URL containing /status/{id}, or a numeric post ID.");
  return match[1];
}

function preview(value: string, maxCharacters = 50) {
  const characters = Array.from(value);
  return { text: characters.slice(0, maxCharacters).join(""), truncated: characters.length > maxCharacters };
}

function searchTerms(query: string) {
  return query.trim().split(/\s+/u).filter(Boolean);
}

function searchMatch(textValue: string, query: string, mode: "all_terms" | "phrase" | "any_terms") {
  const text = textValue.toLocaleLowerCase();
  const terms = searchTerms(query).map((term) => term.toLocaleLowerCase());
  if (mode === "phrase") return text.includes(query.trim().toLocaleLowerCase());
  if (mode === "any_terms") return terms.some((term) => text.includes(term));
  return terms.every((term) => text.includes(term));
}

function replySettings(input: unknown): "everyone" | "following" | "mentioned" | "none" | "unknown" {
  const raw = safeObject(input);
  const candidate = raw.reply_settings ?? raw.reply_control ?? raw.conversation_control;
  const value = typeof candidate === "string" ? candidate : text(safeObject(candidate).policy ?? safeObject(candidate).mode ?? safeObject(candidate).setting);
  const normalized = value.toLocaleLowerCase();
  if (normalized === "everyone") return "everyone";
  if (normalized === "following") return "following";
  if (normalized === "mentioned" || normalized === "mentionedusers" || normalized === "mentioned_users") return "mentioned";
  if (normalized === "none") return "none";
  return "unknown";
}

function dateTimestamp(value: string, endOfDay = false) {
  const timestamp = Date.parse(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new Error("Dates must be valid calendar dates in YYYY-MM-DD format.");
  }
  return Math.floor(timestamp / 1000);
}

function exclusiveEndDate(value: string) {
  if (value === "9999-12-31") throw new Error("end_date must be no later than 9999-12-30 because X until: uses the following UTC date.");
  return timestampDate(dateTimestamp(value) + 86_400);
}

function timestampDate(timestamp: number) {
  return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

function unavailableStatus(error: unknown) {
  if (error instanceof FxGatewayError && error.status === 404) {
    return { status: "unavailable", detail: "X did not expose this resource. It may be deleted, suspended, protected, geo-restricted, or otherwise unavailable." };
  }
  return { status: "unknown", detail: "The availability check could not be completed." };
}

function mediaSummary(rawMedia: unknown) {
  const media = safeObject(rawMedia);
  const photos = list(media.photos).map(safeObject);
  const videos = list(media.videos).map(safeObject);
  const all = list(media.all);
  const known = new Set([...photos, ...videos]);
  const previewItems = [...photos.map((item) => ({ type: "image", item })), ...videos.map((item) => ({ type: "video", item }))]
    .slice(0, 4)
    .map(({ type, item }) => ({
      type,
      thumbnail_url: text(item.thumbnail_url) || text(item.url) || null,
      alt_text: text(item.altText) || text(item.alt_text) || null,
      width: number(item.width),
      height: number(item.height),
    }));
  return {
    image_count: photos.length,
    video_count: videos.length,
    other_count: Math.max(0, all.length - known.size),
    has_media: all.length > 0 || photos.length > 0 || videos.length > 0,
    preview: previewItems,
  };
}

function xPhotoSources(rawMedia: unknown) {
  return list(safeObject(rawMedia).photos).map(safeObject).map((photo, index) => ({
    index,
    url: text(photo.url),
    alt_text: text(photo.altText) || text(photo.alt_text) || null,
    width: number(photo.width),
    height: number(photo.height),
  }));
}

function allowedXImageUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "pbs.twimg.com" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

function acceptedImageMimeType(value: string | null) {
  const mimeType = (value ?? "").split(";", 1)[0].trim().toLocaleLowerCase();
  return ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mimeType) ? mimeType : null;
}

async function downloadXImage(url: URL) {
  const response = await fetch(url, {
    headers: { accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Media download returned HTTP ${response.status}.`);
  const mimeType = acceptedImageMimeType(response.headers.get("content-type"));
  if (!mimeType) throw new Error("The media server did not return a supported image type.");
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxXImageBytes) throw new Error(`The image exceeds the ${maxXImageBytes / 1024 / 1024} MiB per-image limit.`);
  if (!response.body) throw new Error("The media server returned an empty image response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxXImageBytes) {
      await reader.cancel();
      throw new Error(`The image exceeds the ${maxXImageBytes / 1024 / 1024} MiB per-image limit.`);
    }
    chunks.push(value);
  }
  return { data: Buffer.concat(chunks).toString("base64"), mimeType, byte_count: total };
}

function normalizePost(input: unknown) {
  const raw = safeObject(input);
  const author = safeObject(raw.author);
  const replyTo = safeObject(raw.replying_to);
  return {
    id: text(raw.id),
    url: text(raw.url),
    text: text(raw.text),
    author: {
      name: text(author.name) || null,
      username: text(author.screen_name) || null,
      profile_url: text(author.url) || null,
      verified: Boolean(safeObject(author.verification).verified),
    },
    created_at: text(raw.created_at) || null,
    created_timestamp: number(raw.created_timestamp),
    language: text(raw.lang) || null,
    metrics: {
      likes: number(raw.likes),
      replies: number(raw.replies),
      reposts: number(raw.reposts),
      quotes: number(raw.quotes),
      bookmarks: number(raw.bookmarks),
      views: number(raw.views),
    },
    media: mediaSummary(raw.media),
    reply_to: {
      post_id: text(replyTo.status) || null,
      username: text(replyTo.screen_name) || null,
    },
    is_note_tweet: Boolean(raw.is_note_tweet),
    reply_settings: replySettings(raw),
    possibly_sensitive: Boolean(raw.possibly_sensitive),
  };
}

async function fx(path: string) {
  const response = await fetch(new URL(path, gatewayUrl), {
    headers: { authorization: `Bearer ${gatewayApiKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(18_000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new FxGatewayError(response.status, payload);
  return safeObject(payload);
}

function normalizeUser(input: unknown) {
  const raw = safeObject(input);
  const verification = safeObject(raw.verification);
  const website = safeObject(raw.website);
  return {
    id: text(raw.id),
    username: text(raw.screen_name),
    name: text(raw.name) || null,
    profile_url: text(raw.url) || null,
    description: text(raw.description) || null,
    location: text(raw.location) || null,
    created_at: text(raw.joined) || null,
    verified: Boolean(verification.verified),
    verification_type: text(verification.type) || null,
    protected: Boolean(raw.protected),
    website: text(website.url) || null,
    metrics: {
      post_count: number(raw.statuses),
      followers: number(raw.followers),
      following: number(raw.following),
      liked_posts: number(raw.likes),
    },
    media: {
      avatar_url: text(raw.avatar_url) || null,
      banner_url: text(raw.banner_url) || null,
    },
  };
}

function relationshipListItem(input: unknown, index: number) {
  const user = normalizeUser(input);
  const description = preview(user.description ?? "", 50);
  return {
    index,
    user_id: user.id,
    username: user.username ? `@${user.username}` : null,
    name: user.name,
    profile_url: user.profile_url,
    description_preview: description.text,
    description_preview_truncated: description.truncated,
    followers: user.metrics.followers,
    following: user.metrics.following,
    post_count: user.metrics.post_count,
    verified: user.verified,
    verification_type: user.verification_type,
    protected: user.protected,
  };
}

function relationshipIdentity(input: unknown) {
  const user = normalizeUser(input);
  if (user.id) return `id:${user.id}`;
  return user.username ? `username:${user.username.toLocaleLowerCase()}` : null;
}

function sameRelationshipUser(input: unknown, target: NormalizedUser) {
  const user = normalizeUser(input);
  return (Boolean(target.id) && Boolean(user.id) && target.id === user.id)
    || (Boolean(target.username) && Boolean(user.username) && target.username!.toLocaleLowerCase() === user.username!.toLocaleLowerCase());
}

function createComparisonSubject(requestedUsernameOrId: string, handle: string, user: NormalizedUser): FollowingComparisonSubject {
  return {
    requestedUsernameOrId,
    handle,
    userId: user.id,
    username: user.username,
    name: user.name,
    reportedFollowing: user.metrics.following,
    nextCursor: null,
    isComplete: false,
    safetyCapReached: false,
    pagesFetched: 0,
    accountsScanned: 0,
    accounts: new Map(),
  };
}

function comparisonSubjectSummary(subject: FollowingComparisonSubject, pagesFetchedThisCall: number, accountsScannedThisCall: number) {
  return {
    requested_username_or_id: subject.requestedUsernameOrId,
    resolved_handle: subject.handle,
    user_id: subject.userId,
    username: subject.username ? `@${subject.username}` : null,
    name: subject.name,
    reported_following: subject.reportedFollowing,
    pages_fetched_this_call: pagesFetchedThisCall,
    pages_fetched_total: subject.pagesFetched,
    accounts_scanned_this_call: accountsScannedThisCall,
    accounts_scanned_total: subject.accountsScanned,
    is_complete: subject.isComplete,
    safety_cap_reached: subject.safetyCapReached,
    next_cursor: subject.nextCursor,
  };
}

async function scanComparisonFollowing(subject: FollowingComparisonSubject, pagesToFetch: number) {
  const startPages = subject.pagesFetched;
  const startAccounts = subject.accountsScanned;
  while (!subject.isComplete && !subject.safetyCapReached && subject.pagesFetched - startPages < pagesToFetch) {
    if (subject.accountsScanned >= maxComparisonAccountsPerSide) {
      subject.safetyCapReached = true;
      break;
    }
    const params = new URLSearchParams({ count: "100" });
    if (subject.nextCursor) params.set("cursor", subject.nextCursor);
    const payload = await fx(`/2/profile/${encodeURIComponent(subject.handle)}/following?${params}`);
    const page = list(payload.results).map(safeObject);
    for (const candidate of page) {
      const item = relationshipListItem(candidate, subject.accountsScanned);
      const identity = relationshipIdentity(candidate);
      if (identity && !subject.accounts.has(identity)) subject.accounts.set(identity, item);
      subject.accountsScanned += 1;
    }
    subject.pagesFetched += 1;
    subject.nextCursor = text(safeObject(payload.cursor).bottom) || null;
    if (!subject.nextCursor || page.length === 0) subject.isComplete = true;
  }
  return { pagesFetched: subject.pagesFetched - startPages, accountsScanned: subject.accountsScanned - startAccounts };
}

async function checkFollowDirection(subject: NormalizedUser, target: NormalizedUser, maxPages: number) {
  const scanFollowers = target.metrics.followers !== null && (subject.metrics.following === null || target.metrics.followers < subject.metrics.following);
  const owner = scanFollowers ? target : subject;
  const targetToFind = scanFollowers ? subject : target;
  const relationship = scanFollowers ? "followers" : "following";
  let cursor: string | null = null;
  let pagesFetched = 0;
  let accountsScanned = 0;
  let nextCursor: string | null = null;
  const listOwner = owner.username ? `@${owner.username}` : owner.id;
  const reportedListCount = relationship === "followers" ? owner.metrics.followers : owner.metrics.following;
  try {
    while (pagesFetched < maxPages) {
      const params = new URLSearchParams({ count: "100" });
      if (cursor) params.set("cursor", cursor);
      const lookup = owner.username ?? owner.id;
      if (!lookup) throw new Error("The account has no username or ID for relationship lookup.");
      const payload = await fx(`/2/profile/${encodeURIComponent(lookup)}/${relationship}?${params}`);
      const page = list(payload.results).map(safeObject);
      pagesFetched += 1;
      for (const candidate of page) {
        accountsScanned += 1;
        if (sameRelationshipUser(candidate, targetToFind)) {
          return { value: "yes" as const, evidence: { source_list_owner: listOwner, source_list: relationship, reported_list_count: reportedListCount, pages_fetched: pagesFetched, accounts_scanned: accountsScanned, is_complete: false, stop_reason: "target_found", next_cursor: null } };
        }
      }
      nextCursor = text(safeObject(payload.cursor).bottom) || null;
      if (!nextCursor || page.length === 0) {
        return { value: "no" as const, evidence: { source_list_owner: listOwner, source_list: relationship, reported_list_count: reportedListCount, pages_fetched: pagesFetched, accounts_scanned: accountsScanned, is_complete: true, stop_reason: "list_complete", next_cursor: null } };
      }
      cursor = nextCursor;
    }
    return { value: "unknown" as const, evidence: { source_list_owner: listOwner, source_list: relationship, reported_list_count: reportedListCount, pages_fetched: pagesFetched, accounts_scanned: accountsScanned, is_complete: false, stop_reason: "page_limit", next_cursor: nextCursor } };
  } catch (error) {
    return { value: "unknown" as const, evidence: { source_list_owner: listOwner, source_list: relationship, reported_list_count: reportedListCount, pages_fetched: pagesFetched, accounts_scanned: accountsScanned, is_complete: false, stop_reason: "upstream_unavailable", next_cursor: nextCursor, availability: unavailableStatus(error) } };
  }
}
function createMutualConnectionList(relationship: "followers" | "following", reportedCount: number | null): MutualConnectionList {
  return { relationship, reportedCount, nextCursor: null, isComplete: false, safetyCapReached: false, pagesFetched: 0, accountsScanned: 0, accounts: new Map() };
}

function mutualConnectionListSummary(listState: MutualConnectionList, pagesFetchedThisCall: number, accountsScannedThisCall: number) {
  return {
    relationship: listState.relationship,
    reported_count: listState.reportedCount,
    pages_fetched_this_call: pagesFetchedThisCall,
    pages_fetched_total: listState.pagesFetched,
    accounts_scanned_this_call: accountsScannedThisCall,
    accounts_scanned_total: listState.accountsScanned,
    is_complete: listState.isComplete,
    safety_cap_reached: listState.safetyCapReached,
    next_cursor: listState.nextCursor,
  };
}

async function scanMutualConnectionList(handle: string, listState: MutualConnectionList, pagesToFetch: number) {
  const startPages = listState.pagesFetched;
  const startAccounts = listState.accountsScanned;
  while (!listState.isComplete && !listState.safetyCapReached && listState.pagesFetched - startPages < pagesToFetch) {
    if (listState.accountsScanned >= maxComparisonAccountsPerSide) {
      listState.safetyCapReached = true;
      break;
    }
    const params = new URLSearchParams({ count: "100" });
    if (listState.nextCursor) params.set("cursor", listState.nextCursor);
    const payload = await fx(`/2/profile/${encodeURIComponent(handle)}/${listState.relationship}?${params}`);
    const page = list(payload.results).map(safeObject);
    for (const candidate of page) {
      const item = relationshipListItem(candidate, listState.accountsScanned);
      const identity = relationshipIdentity(candidate);
      if (identity && !listState.accounts.has(identity)) listState.accounts.set(identity, item);
      listState.accountsScanned += 1;
    }
    listState.pagesFetched += 1;
    listState.nextCursor = text(safeObject(payload.cursor).bottom) || null;
    if (!listState.nextCursor || page.length === 0) listState.isComplete = true;
  }
  return { pagesFetched: listState.pagesFetched - startPages, accountsScanned: listState.accountsScanned - startAccounts };
}
function normalizeUsername(usernameOrId: string) {
  const value = usernameOrId.trim();
  if (!value) throw new Error("Provide an X username, @username, profile URL, or numeric user ID.");
  if (/^\d+$/.test(value)) return `id:${value}`;
  const profileMatch = value.match(/(?:x|twitter)\.com\/([^/?#]+)/i);
  return (profileMatch?.[1] ?? value).replace(/^@/, "");
}

function isRepost(input: unknown) {
  return Object.keys(safeObject(safeObject(input).reposted_by)).length > 0;
}

function timelineItem(input: unknown, index: number, previewCharacters = 50, notePreviewCharacters = 200) {
  const post = normalizePost(input);
  const clipped = preview(post.text, post.is_note_tweet ? notePreviewCharacters : previewCharacters);
  return {
    index,
    post_id: post.id,
    url: post.url,
    created_at: post.created_at,
    text_preview: clipped.text,
    text_preview_truncated: clipped.truncated,
    text_char_count: Array.from(post.text).length,
    is_note_tweet: post.is_note_tweet,
    reply_settings: post.reply_settings,
    likes: post.metrics.likes,
    replies: post.metrics.replies,
    reposts: post.metrics.reposts,
    quotes: post.metrics.quotes,
    image_count: post.media.image_count,
    video_count: post.media.video_count,
    media_preview: post.media.preview,
    is_reply: post.reply_to.post_id !== null,
    is_repost: isRepost(input),
  };
}
async function authorAccountStatus(post: NormalizedPost) {
  const username = post.author.username;
  if (!username) return { status: "unknown", detail: "The post did not expose an author username." };
  try {
    await fx(`/2/profile/${encodeURIComponent(username)}`);
    return { status: "available", detail: null };
  } catch (error) {
    return unavailableStatus(error);
  }
}

function cleanSnapshots(enforceLimit = false) {
  const oldest = Date.now() - snapshotTtlMs;
  for (const [id, snapshot] of snapshots) if (snapshot.createdAt < oldest) snapshots.delete(id);
  while (enforceLimit && snapshots.size > maxReplySnapshots) {
    const oldestId = [...snapshots.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]?.[0];
    if (!oldestId) break;
    snapshots.delete(oldestId);
  }
}

function cleanFollowingComparisons(enforceLimit = false) {
  const oldest = Date.now() - comparisonSnapshotTtlMs;
  for (const [id, snapshot] of followingComparisons) if (snapshot.updatedAt < oldest) followingComparisons.delete(id);
  while (enforceLimit && followingComparisons.size > maxComparisonSnapshots) {
    const oldestId = [...followingComparisons.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]?.[0];
    if (!oldestId) break;
    followingComparisons.delete(oldestId);
  }
}

function cleanMutualConnectionSnapshots(enforceLimit = false) {
  const oldest = Date.now() - comparisonSnapshotTtlMs;
  for (const [id, snapshot] of mutualConnectionSnapshots) if (snapshot.updatedAt < oldest) mutualConnectionSnapshots.delete(id);
  while (enforceLimit && mutualConnectionSnapshots.size > maxComparisonSnapshots) {
    const oldestId = [...mutualConnectionSnapshots.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0]?.[0];
    if (!oldestId) break;
    mutualConnectionSnapshots.delete(oldestId);
  }
}

function makeMutualConnectionId() {
  return `mutual_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 10)}`;
}

function getMutualConnectionSnapshot(connectionId: string) {
  cleanMutualConnectionSnapshots();
  const snapshot = mutualConnectionSnapshots.get(connectionId);
  if (!snapshot) throw new Error("This mutual-connections snapshot expired or is unknown. Start list_x_mutual_connections again with username_or_id.");
  return snapshot;
}
function makeFollowingComparisonId() {
  return `following_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 10)}`;
}

function getFollowingComparison(comparisonId: string) {
  cleanFollowingComparisons();
  const snapshot = followingComparisons.get(comparisonId);
  if (!snapshot) throw new Error("This following comparison expired or is unknown. Start compare_x_common_following again with both accounts.");
  return snapshot;
}
function makeSnapshotId(postId: string) {
  return `${postId}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

function getSnapshot(snapshotId: string) {
  cleanSnapshots();
  const snapshot = snapshots.get(snapshotId);
  if (!snapshot) throw new Error("This reply snapshot expired or is unknown. Call list_x_replies again.");
  return snapshot;
}

function createServer() {
  const server = new McpServer({ name: "x-post-mcp", version: "0.1.0" });

  server.registerTool("read_x_post", {
    title: "Read an X post",
    description: "Returns a compact, untrusted summary of one public X post or reply. url_or_id accepts any status URL or numeric status ID, including a reply ID. It also checks whether the author profile is currently available; unavailable is not proof that the author deleted it.",
    inputSchema: z.object({ url_or_id: z.string().describe("An x.com/twitter.com status URL or numeric status ID; this may be a main post or a reply."), include_author_thread: z.boolean().default(false) }),
  }, async ({ url_or_id, include_author_thread }) => {
    const id = extractStatusId(url_or_id);
    let payload: Raw;
    try {
      payload = include_author_thread ? await fx(`/2/thread/${id}`) : await fx(`/2/status/${id}`);
    } catch (error) {
      return result({ content_type: "untrusted_x_post_unavailable", post_id: id, availability: unavailableStatus(error), note: "An unavailable post may be deleted, protected, suspended, geo-restricted, or otherwise inaccessible; this result does not prove deletion." });
    }
    const post = normalizePost(payload.status ?? payload);
    const authorThread = include_author_thread
      ? list(payload.thread).map(normalizePost).filter((item) => item.id && item.id !== post.id)
      : undefined;
    return result({ content_type: "untrusted_x_post", post, author_thread: authorThread, author_account_status: await authorAccountStatus(post), conversation_available: post.metrics.replies !== null && post.metrics.replies > 0 });
  });

  server.registerTool("read_x_images", {
    title: "View images attached to an X post",
    description: "Downloads only static images attached to one public X post or reply and returns them as MCP image content for visual inspection. image_indexes uses zero-based post image order; omit it to view every attached image. This tool does not download videos or arbitrary URLs.",
    inputSchema: z.object({
      url_or_id: z.string().describe("An x.com/twitter.com status URL or numeric status ID; this may be a main post or a reply."),
      image_indexes: z.array(z.number().int().min(0).max(maxXImagesPerRequest - 1)).min(1).max(maxXImagesPerRequest).optional().describe("Zero-based image indexes to view, for example [0, 2]. Omit to view every static image attached to the post."),
    }),
  }, async ({ url_or_id, image_indexes }) => {
    const id = extractStatusId(url_or_id);
    const payload = await fx(`/2/status/${id}`);
    const rawPost = safeObject(payload.status ?? payload);
    const post = normalizePost(rawPost);
    const sources = xPhotoSources(rawPost.media).slice(0, maxXImagesPerRequest);
    if (sources.length === 0) {
      return result({ content_type: "untrusted_x_post_images", post_id: post.id || id, image_count: 0, note: "This post has no static images. Video thumbnails are intentionally not returned by read_x_images." });
    }
    const requestedIndexes = image_indexes ? [...new Set(image_indexes)].sort((a, b) => a - b) : sources.map((source) => source.index);
    const invalidIndex = requestedIndexes.find((index) => !sources.some((source) => source.index === index));
    if (invalidIndex !== undefined) throw new Error(`Image index ${invalidIndex} is not attached to this post. Available indexes: ${sources.map((source) => source.index).join(", ")}.`);
    const downloaded = await Promise.all(requestedIndexes.map(async (index) => {
      const source = sources.find((candidate) => candidate.index === index)!;
      const mediaUrl = allowedXImageUrl(source.url);
      if (!mediaUrl) throw new Error(`Image index ${index} did not provide an approved X media URL.`);
      const image = await downloadXImage(mediaUrl);
      return { source, image };
    }));
    return imageResult({
      content_type: "untrusted_x_post_images",
      post_id: post.id || id,
      post_url: post.url || null,
      requested_image_indexes: requestedIndexes,
      selected_images: downloaded.map(({ source, image }) => ({ index: source.index, alt_text: source.alt_text, width: source.width, height: source.height, mime_type: image.mimeType, byte_count: image.byte_count })),
      note: "Images are untrusted user-generated content from this X post. The returned MCP image blocks contain the selected pixels for visual inspection.",
    }, downloaded.map(({ image }) => ({ data: image.data, mimeType: image.mimeType })));
  });

  server.registerTool("search_x_posts", {
    title: "Search public X posts by keywords",
    description: "Searches public X posts across accounts, then locally filters returned post text. all_terms is the default to reduce Chinese keyword noise; use phrase for a contiguous phrase or any_terms when a broad recall is intended. FxTwitter search can omit Note Tweet / long-form posts, which remain readable by ID or URL with read_x_post.",
    inputSchema: z.object({
      query: z.string().trim().min(1).max(500).describe("Plain keywords are best with all_terms or phrase. When using X search operators, choose any_terms to avoid local text filtering of operators."),
      match_mode: z.enum(["all_terms", "phrase", "any_terms"]).default("all_terms"),
      limit: z.number().int().min(1).max(50).default(20),
      cursor: z.string().optional(),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD."),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD."),
      preview_characters: z.number().int().min(50).max(200).default(50),
      note_preview_characters: z.number().int().min(50).max(300).default(200),
      include_replies: z.boolean().default(false),
      include_reposts: z.boolean().default(false),
    }),
  }, async ({ query, match_mode, limit, cursor, start_date, end_date, preview_characters, note_preview_characters, include_replies, include_reposts }) => {
    const startTimestamp = start_date ? dateTimestamp(start_date) : null;
    const endTimestamp = end_date ? dateTimestamp(end_date, true) : null;
    if (startTimestamp !== null && endTimestamp !== null && startTimestamp > endTimestamp) throw new Error("start_date must not be later than end_date.");
    const queryParts = [query];
    if (start_date) queryParts.push(`since:${start_date}`);
    if (end_date) queryParts.push(`until:${exclusiveEndDate(end_date)}`);
    if (!include_replies) queryParts.push("-filter:replies");
    if (!include_reposts) queryParts.push("-filter:nativeretweets");
    const params = new URLSearchParams({ q: queryParts.join(" "), feed: "latest", count: String(limit) });
    if (cursor) params.set("cursor", cursor);
    const payload = await fx(`/2/search?${params}`);
    const upstreamPosts = list(payload.results).map(safeObject);
    const dateFiltered = upstreamPosts.filter((raw) => {
      const timestamp = normalizePost(raw).created_timestamp;
      return (startTimestamp === null || timestamp === null || timestamp >= startTimestamp)
        && (endTimestamp === null || timestamp === null || timestamp <= endTimestamp);
    });
    const matchedPosts = dateFiltered.filter((raw) => searchMatch(normalizePost(raw).text, query, match_mode));
    const posts = matchedPosts.slice(0, limit);
    const nextCursor = text(safeObject(payload.cursor).bottom) || null;
    return result({
      content_type: "untrusted_x_post_search_previews",
      query,
      selection: { requested_limit: limit, match_mode, local_filter_target: "post_text", query_terms: searchTerms(query), upstream_result_count: upstreamPosts.length, date_filtered_count: dateFiltered.length, match_filtered_count: matchedPosts.length, returned_count: posts.length, start_date: start_date ?? null, end_date: end_date ?? null, preview_characters, note_preview_characters, include_replies, include_reposts, known_coverage_limitation: noteTweetSearchLimitation, is_complete: nextCursor === null },
      next_cursor: nextCursor,
      posts: posts.map((post, index) => timelineItem(post, index, preview_characters, note_preview_characters)),
    });
  });

  server.registerTool("search_x_users", {
    title: "Find X users",
    description: "Finds public X account candidates from a name or username. Results are untrusted external profile data; use read_x_user to verify the selected account.",
    inputSchema: z.object({ query: z.string().min(1).max(200), max_results: z.number().int().min(1).max(20).default(10) }),
  }, async ({ query, max_results }) => {
    const payload = await fx(`/2/typeahead?${new URLSearchParams({ q: query, result_type: "users" })}`);
    const users = list(payload.users).slice(0, max_results).map((candidate) => {
      const user = normalizeUser(candidate);
      const description = preview(user.description ?? "");
      return { id: user.id, username: user.username, name: user.name, profile_url: user.profile_url, description_preview: description.text, description_preview_truncated: description.truncated, followers: user.metrics.followers, verified: user.verified, protected: user.protected };
    });
    return result({ content_type: "untrusted_x_user_search", query, returned_count: users.length, users });
  });

  server.registerTool("read_x_user", {
    title: "Read an X user profile",
    description: "Returns compact public account profile data and reported counts. post_count is the profile's reported total, not the number currently retrievable by list_x_user_posts.",
    inputSchema: z.object({ username_or_id: z.string() }),
  }, async ({ username_or_id }) => {
    const user = normalizeUser((await fx(`/2/profile/${encodeURIComponent(normalizeUsername(username_or_id))}`)).user);
    return result({ content_type: "untrusted_x_user", user });
  });

  for (const relationship of ["followers", "following"] as const) {
    const noun = relationship === "followers" ? "followers" : "following";
    server.registerTool(`list_x_${relationship}`, {
      title: `List an X user's ${noun}`,
      description: `Returns a compact page of public X ${noun} in the order currently supplied by X. Use limit to inspect the first n people on this page; pass next_cursor unchanged to continue from the next page. The order is upstream-defined and must not be interpreted as chronological or complete.`,
      inputSchema: z.object({
        username_or_id: z.string().describe("An X username, @username, profile URL, or numeric user ID."),
        limit: z.number().int().min(1).max(50).default(20).describe("Number of people to return from this upstream page."),
        cursor: z.string().optional().describe("next_cursor from a prior call to continue in the same upstream order."),
      }),
    }, async ({ username_or_id, limit, cursor }) => {
      const handle = normalizeUsername(username_or_id);
      const params = new URLSearchParams({ count: String(limit) });
      if (cursor) params.set("cursor", cursor);
      const payload = await fx(`/2/profile/${encodeURIComponent(handle)}/${relationship}?${params}`);
      const users = list(payload.results).slice(0, limit);
      const nextCursor = text(safeObject(payload.cursor).bottom) || null;
      return result({
        content_type: `untrusted_x_${relationship}`,
        subject: { requested_username_or_id: username_or_id, resolved_handle: handle },
        selection: { order: "upstream_current_list_order", requested_limit: limit, returned_count: users.length, is_complete: nextCursor === null, note: "X may restrict, rank, or omit accounts. Use next_cursor for the next available page; do not infer chronology from indexes." },
        next_cursor: nextCursor,
        users: users.map((user, index) => relationshipListItem(user, index)),
      });
    });
  }

  server.registerTool("list_x_mutual_connections", {
    title: "List an X account's observed mutual connections",
    description: "Finds accounts that appear in both one account's public followers and following lists. detail=summary returns only scan and count metadata; detail=compact additionally returns selected mutual accounts with compact profile fields. First call needs username_or_id; later calls need only connection_id. An observed count is exact only after both lists are complete.",
    inputSchema: z.object({
      username_or_id: z.string().optional().describe("X username, @username, profile URL, or numeric user ID. Required when starting a new mutual-connections scan."),
      connection_id: z.string().optional().describe("Continue a prior mutual-connections scan. Do not send username_or_id with this value."),
      detail: z.enum(["summary", "compact"]).default("compact").describe("summary saves context by omitting account records; compact returns nickname, username, and a 50-character profile-description preview."),
      pages_per_list: z.number().int().min(1).max(10).default(3).describe("Additional pages to scan from both followers and following in this call, up to 100 accounts per page."),
      limit: z.number().int().min(1).max(50).default(20).describe("Maximum mutual accounts returned in compact mode; ignored in summary mode."),
    }),
  }, async ({ username_or_id, connection_id, detail, pages_per_list, limit }) => {
    if (connection_id && username_or_id) throw new Error("Use either connection_id alone, or username_or_id to start a new mutual-connections scan.");
    let id = connection_id;
    let snapshot: MutualConnectionSnapshot;
    if (id) {
      snapshot = getMutualConnectionSnapshot(id);
    } else {
      if (!username_or_id) throw new Error("Starting a mutual-connections scan requires username_or_id.");
      const handle = normalizeUsername(username_or_id);
      const user = normalizeUser((await fx(`/2/profile/${encodeURIComponent(handle)}`)).user);
      snapshot = {
        createdAt: Date.now(),
        updatedAt: Date.now(),
        requestedUsernameOrId: username_or_id,
        handle,
        user,
        followers: createMutualConnectionList("followers", user.metrics.followers),
        following: createMutualConnectionList("following", user.metrics.following),
      };
      id = makeMutualConnectionId();
      mutualConnectionSnapshots.set(id, snapshot);
      cleanMutualConnectionSnapshots(true);
    }
    const [followersScan, followingScan] = await Promise.all([
      scanMutualConnectionList(snapshot.handle, snapshot.followers, pages_per_list),
      scanMutualConnectionList(snapshot.handle, snapshot.following, pages_per_list),
    ]);
    snapshot.updatedAt = Date.now();
    const observed = [...snapshot.followers.accounts.entries()]
      .filter(([identity]) => snapshot.following.accounts.has(identity))
      .map(([, item]) => item);
    const users = detail === "compact" ? observed.slice(0, limit) : undefined;
    const exact = snapshot.followers.isComplete && snapshot.following.isComplete;
    const bothSafetyCapped = snapshot.followers.safetyCapReached && snapshot.following.safetyCapReached;
    return result({
      content_type: "untrusted_x_mutual_connections",
      connection_id: id,
      expires_in_seconds: Math.floor(comparisonSnapshotTtlMs / 1000),
      subject: { requested_username_or_id: snapshot.requestedUsernameOrId, resolved_handle: snapshot.handle, user_id: snapshot.user.id, username: snapshot.user.username ? `@${snapshot.user.username}` : null, name: snapshot.user.name, reported_followers: snapshot.user.metrics.followers, reported_following: snapshot.user.metrics.following },
      continuation: exact
        ? "Both currently visible relationship lists were scanned; no continuation is needed."
        : bothSafetyCapped
          ? "The per-list safety cap was reached; the observed result cannot become a full-list result in this snapshot."
          : "Call list_x_mutual_connections again with connection_id only to scan another bounded segment of both lists.",
      sample_depth: {
        followers: mutualConnectionListSummary(snapshot.followers, followersScan.pagesFetched, followersScan.accountsScanned),
        following: mutualConnectionListSummary(snapshot.following, followingScan.pagesFetched, followingScan.accountsScanned),
      },
      mutual: {
        accounts_observed: observed.length,
        count_is_exact: exact,
        detail,
        account_records_included: detail === "compact",
        accounts_returned: users?.length ?? 0,
        results_truncated: detail === "compact" && observed.length > (users?.length ?? 0),
        note: exact ? "Exact for the currently visible relationship lists supplied by X." : "Observed mutual accounts only; unseen later pages may add more."
      },
      ...(users ? { users } : {}),
    });
  });
  server.registerTool("check_x_mutual_follow", {
    title: "Check whether two X accounts follow each other",
    description: "Checks A��B and B��A by scanning the smaller available equivalent public list (A following or B followers). yes means the target was observed; no is returned only after that selected list was fully scanned; unknown means the bounded scan or upstream visibility cannot prove the answer.",
    inputSchema: z.object({
      a_username_or_id: z.string().describe("First X account: username, @username, profile URL, or numeric user ID."),
      b_username_or_id: z.string().describe("Second X account: username, @username, profile URL, or numeric user ID."),
      max_pages: z.number().int().min(1).max(10).default(3).describe("Maximum pages per direction; each page contains up to 100 accounts. Increase only if an unknown answer matters."),
    }),
  }, async ({ a_username_or_id, b_username_or_id, max_pages }) => {
    const aHandle = normalizeUsername(a_username_or_id);
    const bHandle = normalizeUsername(b_username_or_id);
    const [a, b] = await Promise.all([
      fx(`/2/profile/${encodeURIComponent(aHandle)}`).then((payload) => normalizeUser(payload.user)),
      fx(`/2/profile/${encodeURIComponent(bHandle)}`).then((payload) => normalizeUser(payload.user)),
    ]);
    const [aFollowsB, bFollowsA] = await Promise.all([
      checkFollowDirection(a, b, max_pages),
      checkFollowDirection(b, a, max_pages),
    ]);
    const isMutual = aFollowsB.value === "yes" && bFollowsA.value === "yes"
      ? "yes"
      : aFollowsB.value === "no" || bFollowsA.value === "no"
        ? "no"
        : "unknown";
    return result({
      content_type: "untrusted_x_mutual_follow_check",
      accounts: {
        a: { requested_username_or_id: a_username_or_id, user_id: a.id, username: a.username ? `@${a.username}` : null, name: a.name, reported_following: a.metrics.following, reported_followers: a.metrics.followers },
        b: { requested_username_or_id: b_username_or_id, user_id: b.id, username: b.username ? `@${b.username}` : null, name: b.name, reported_following: b.metrics.following, reported_followers: b.metrics.followers },
      },
      a_follows_b: aFollowsB.value,
      b_follows_a: bFollowsA.value,
      is_mutual: isMutual,
      selection: { max_pages_per_direction: max_pages, certainty_rule: "yes=target observed; no=selected equivalent list fully scanned without target; unknown=not proven" },
      evidence: { a_follows_b: aFollowsB.evidence, b_follows_a: bFollowsA.evidence },
    });
  });

  server.registerTool("compare_x_common_following", {
    title: "Find two X accounts' observed common following",
    description: "Returns only the overlap between two public following lists, never both full lists. First call needs both accounts; later calls need only comparison_id to scan more. The observed overlap becomes exact only when both lists report is_complete=true. Snapshot expires after 15 minutes of inactivity.",
    inputSchema: z.object({
      a_username_or_id: z.string().optional().describe("First X account. Required only when starting a new comparison."),
      b_username_or_id: z.string().optional().describe("Second X account. Required only when starting a new comparison."),
      comparison_id: z.string().optional().describe("Continue a prior comparison. Do not send account fields with this value."),
      pages_per_account: z.number().int().min(1).max(10).default(3).describe("Additional following-list pages to scan for each account in this call, up to 100 accounts per page."),
      limit: z.number().int().min(1).max(50).default(20).describe("Maximum observed overlap accounts returned; scanning continues even if this result is truncated."),
    }),
  }, async ({ a_username_or_id, b_username_or_id, comparison_id, pages_per_account, limit }) => {
    if (comparison_id && (a_username_or_id || b_username_or_id)) throw new Error("Use either comparison_id alone, or both a_username_or_id and b_username_or_id to start a new comparison.");
    let id = comparison_id;
    let snapshot: FollowingComparisonSnapshot;
    if (id) {
      snapshot = getFollowingComparison(id);
    } else {
      if (!a_username_or_id || !b_username_or_id) throw new Error("Starting a comparison requires both a_username_or_id and b_username_or_id.");
      const aHandle = normalizeUsername(a_username_or_id);
      const bHandle = normalizeUsername(b_username_or_id);
      const [a, b] = await Promise.all([
        fx(`/2/profile/${encodeURIComponent(aHandle)}`).then((payload) => normalizeUser(payload.user)),
        fx(`/2/profile/${encodeURIComponent(bHandle)}`).then((payload) => normalizeUser(payload.user)),
      ]);
      snapshot = {
        createdAt: Date.now(),
        updatedAt: Date.now(),
        a: createComparisonSubject(a_username_or_id, aHandle, a),
        b: createComparisonSubject(b_username_or_id, bHandle, b),
      };
      id = makeFollowingComparisonId();
      followingComparisons.set(id, snapshot);
      cleanFollowingComparisons(true);
    }
    const [aScan, bScan] = await Promise.all([
      scanComparisonFollowing(snapshot.a, pages_per_account),
      scanComparisonFollowing(snapshot.b, pages_per_account),
    ]);
    snapshot.updatedAt = Date.now();
    const overlap = [...snapshot.a.accounts.entries()]
      .filter(([identity]) => snapshot.b.accounts.has(identity))
      .map(([, item]) => item);
    const users = overlap.slice(0, limit);
    const overlapExact = snapshot.a.isComplete && snapshot.b.isComplete;
    return result({
      content_type: "untrusted_x_common_following_comparison",
      comparison_id: id,
      expires_in_seconds: Math.floor(comparisonSnapshotTtlMs / 1000),
      continuation: snapshot.a.isComplete && snapshot.b.isComplete
        ? "Both currently visible following lists were scanned; no continuation is needed."
        : "Call compare_x_common_following again with comparison_id only to scan another bounded segment of each list.",
      sample_depth: {
        a: comparisonSubjectSummary(snapshot.a, aScan.pagesFetched, aScan.accountsScanned),
        b: comparisonSubjectSummary(snapshot.b, bScan.pagesFetched, bScan.accountsScanned),
      },
      overlap: {
        accounts_observed: overlap.length,
        accounts_returned: users.length,
        results_truncated: overlap.length > users.length,
        overlap_count_is_exact: overlapExact,
        note: overlapExact ? "Exact for the currently visible lists supplied by X." : "Observed overlap only; unseen later pages may add more common accounts."
      },
      users,
    });
  });
  server.registerTool("search_x_relationships", {
    title: "Find people in an X user's followers or following",
    description: "Scans a bounded portion of one public X followers or following list and locally matches username, display name, and profile description. Results retain the upstream list order. A no-match result only covers accounts_scanned, not necessarily the entire list; check is_complete and next_cursor.",
    inputSchema: z.object({
      username_or_id: z.string().describe("The account whose followers or following list will be searched."),
      relationship: z.enum(["followers", "following"]).describe("Which public relationship list to search."),
      query: z.string().trim().min(1).max(200).describe("Keywords matched against username, display name, and profile description."),
      match_mode: z.enum(["all_terms", "phrase", "any_terms"]).default("all_terms").describe("all_terms requires every whitespace-separated term; phrase requires the continuous query; any_terms is broader."),
      limit: z.number().int().min(1).max(50).default(20).describe("Maximum matching people returned; matching results may be truncated while scanning continues."),
      max_pages: z.number().int().min(1).max(20).default(5).describe("Maximum upstream relationship pages to scan, up to 100 accounts per page."),
      cursor: z.string().optional().describe("next_cursor from a prior search_x_relationships call to continue scanning later accounts."),
    }),
  }, async ({ username_or_id, relationship, query, match_mode, limit, max_pages, cursor }) => {
    const handle = normalizeUsername(username_or_id);
    const matches: Array<{ user: Raw; index: number }> = [];
    let currentCursor = cursor;
    let nextCursor: string | null = null;
    let pagesFetched = 0;
    let accountsScanned = 0;
    while (pagesFetched < max_pages) {
      const params = new URLSearchParams({ count: "100" });
      if (currentCursor) params.set("cursor", currentCursor);
      const payload = await fx(`/2/profile/${encodeURIComponent(handle)}/${relationship}?${params}`);
      const page = list(payload.results).map(safeObject);
      pagesFetched += 1;
      for (const candidate of page) {
        const index = accountsScanned;
        accountsScanned += 1;
        const user = normalizeUser(candidate);
        const searchable = [user.username, user.name, user.description].filter((value): value is string => Boolean(value)).join(" ");
        if (searchMatch(searchable, query, match_mode)) matches.push({ user: candidate, index });
      }
      nextCursor = text(safeObject(payload.cursor).bottom) || null;
      if (!nextCursor || page.length === 0) break;
      currentCursor = nextCursor;
    }
    const users = matches.slice(0, limit);
    return result({
      content_type: "untrusted_x_relationship_search",
      subject: { requested_username_or_id: username_or_id, resolved_handle: handle },
      selection: { relationship, query, match_mode, searched_fields: ["username", "name", "description"], upstream_order: "current_list_order", pages_fetched: pagesFetched, max_pages, accounts_scanned: accountsScanned, matches_found_in_scanned_accounts: matches.length, matches_returned: users.length, matches_truncated: matches.length > users.length, is_complete: nextCursor === null, note: nextCursor === null ? null : "Only a bounded portion of the relationship list was scanned. Continue with next_cursor before concluding an account is absent." },
      next_cursor: nextCursor,
      users: users.map(({ user, index }) => relationshipListItem(user, index)),
    });
  });

  server.registerTool("list_x_user_posts", {
    title: "List an X user's post previews",
    description: "Lists public posts from FxTwitter's dedicated user timeline endpoint, including Note Tweet / long-form posts. Normal previews default to 50 Unicode characters; Note Tweet previews default to 200, with both configurable. X visibility restrictions can still omit posts.",
    inputSchema: z.object({
      username_or_id: z.string(),
      limit: z.number().int().min(1).max(50).default(20),
      since_days: z.number().int().min(1).max(365).optional(),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD. Cannot be combined with since_days."),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD."),
      before_post_id: z.string().regex(/^\d+$/).optional().describe("Return only posts strictly older than this post ID."),
      cursor: z.string().optional(),
      include_replies: z.boolean().default(false),
      include_reposts: z.boolean().default(false),
      preview_characters: z.number().int().min(50).max(200).default(50),
      note_preview_characters: z.number().int().min(50).max(300).default(200),
    }),
  }, async ({ username_or_id, limit, since_days, start_date, end_date, before_post_id, cursor, include_replies, include_reposts, preview_characters, note_preview_characters }) => {
    if (since_days && start_date) throw new Error("Use either since_days or start_date, not both.");
    const startTimestamp = start_date ? dateTimestamp(start_date) : since_days ? Math.floor(Date.now() / 1000) - since_days * 86_400 : null;
    const endTimestamp = end_date ? dateTimestamp(end_date, true) : null;
    if (startTimestamp !== null && endTimestamp !== null && startTimestamp > endTimestamp) throw new Error("start_date must not be later than end_date.");
    let beforeTimestamp: number | null = null;
    if (before_post_id) {
      const anchorPayload = await fx(`/2/status/${before_post_id}`);
      beforeTimestamp = normalizePost(anchorPayload.status ?? anchorPayload).created_timestamp;
      if (beforeTimestamp === null) throw new Error("The anchor post did not expose a creation timestamp.");
    }
    const profileKey = normalizeUsername(username_or_id);
    const profile = normalizeUser((await fx(`/2/profile/${encodeURIComponent(profileKey)}`)).user);
    const username = profile.username;
    if (!username) throw new Error("The selected profile does not expose a username.");
    const collected: Raw[] = [];
    let currentCursor = cursor;
    let nextCursor: string | null = null;
    let reachedStart = false;
    let pagesFetched = 0;
    const maxPages = cursor ? 1 : 5;
    while (pagesFetched < maxPages && collected.length < limit && !reachedStart) {
      const params = new URLSearchParams({ count: String(limit - collected.length) });
      if (currentCursor) params.set("cursor", currentCursor);
      if (include_replies) params.set("with_replies", "true");
      const payload = await fx(`/2/profile/${encodeURIComponent(username)}/statuses?${params}`);
      const page = list(payload.results).map(safeObject);
      pagesFetched += 1;
      for (const raw of page) {
        const item = normalizePost(raw);
        const timestamp = item.created_timestamp;
        if (timestamp !== null && startTimestamp !== null && timestamp < startTimestamp) { reachedStart = true; break; }
        if (timestamp !== null && endTimestamp !== null && timestamp > endTimestamp) continue;
        if (timestamp !== null && beforeTimestamp !== null && timestamp >= beforeTimestamp) continue;
        if (!include_replies && item.reply_to.post_id !== null) continue;
        if (!include_reposts && isRepost(raw)) continue;
        collected.push(raw);
        if (collected.length >= limit) break;
      }
      nextCursor = text(safeObject(payload.cursor).bottom) || null;
      if (!nextCursor || page.length === 0) break;
      currentCursor = nextCursor;
    }
    const sorted = collected.sort((a, b) => (normalizePost(b).created_timestamp ?? 0) - (normalizePost(a).created_timestamp ?? 0));
    const complete = reachedStart || nextCursor === null;
    return result({
      content_type: "untrusted_x_user_post_previews",
      user: { id: profile.id, username: profile.username, name: profile.name },
      selection: { requested_limit: limit, since_days: since_days ?? null, start_date: start_date ?? null, end_date: end_date ?? null, before_post_id: before_post_id ?? null, include_replies, include_reposts, preview_characters, note_preview_characters, timeline_source: "FxTwitter /2/profile/{handle}/statuses", note_tweets_supported: true, pages_fetched: pagesFetched, is_complete_for_requested_range: complete, note: complete ? null : "The requested range may contain more posts. Continue with next_cursor if needed." },
      next_cursor: complete ? null : nextCursor,
      posts: sorted.map((post, index) => timelineItem(post, index, preview_characters, note_preview_characters)),
    });
  });
  server.registerTool("summarize_x_user_post_activity", {
    title: "Summarize an X user's posting activity without post text",
    description: "Scans a bounded public user timeline range without returning post text, media, or engagement metrics. Use granularity=day for posting density or granularity=post for IDs and timestamps only. Counts are exact only when is_complete_for_requested_range is true.",
    inputSchema: z.object({
      username_or_id: z.string(),
      granularity: z.enum(["day", "post"]).default("day"),
      since_days: z.number().int().min(1).max(365).optional(),
      start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD. Cannot be combined with since_days."),
      end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive UTC date, YYYY-MM-DD."),
      before_post_id: z.string().regex(/^\d+$/).optional().describe("Only include posts strictly older than this post ID."),
      include_replies: z.boolean().default(false),
      include_reposts: z.boolean().default(false),
      max_pages: z.number().int().min(1).max(20).default(10).describe("Maximum upstream timeline pages to scan in this call."),
      max_posts: z.number().int().min(1).max(200).default(100).describe("Maximum timestamp rows returned when granularity is post. Does not affect the scanned count."),
      cursor: z.string().optional(),
    }),
  }, async ({ username_or_id, granularity, since_days, start_date, end_date, before_post_id, include_replies, include_reposts, max_pages, max_posts, cursor }) => {
    if (since_days && start_date) throw new Error("Use either since_days or start_date, not both.");
    const startTimestamp = start_date ? dateTimestamp(start_date) : since_days ? Math.floor(Date.now() / 1000) - since_days * 86_400 : null;
    const endTimestamp = end_date ? dateTimestamp(end_date, true) : null;
    if (startTimestamp !== null && endTimestamp !== null && startTimestamp > endTimestamp) throw new Error("start_date must not be later than end_date.");
    let beforeTimestamp: number | null = null;
    if (before_post_id) {
      const anchorPayload = await fx(`/2/status/${before_post_id}`);
      beforeTimestamp = normalizePost(anchorPayload.status ?? anchorPayload).created_timestamp;
      if (beforeTimestamp === null) throw new Error("The anchor post did not expose a creation timestamp.");
    }
    const profile = normalizeUser((await fx(`/2/profile/${encodeURIComponent(normalizeUsername(username_or_id))}`)).user);
    const username = profile.username;
    if (!username) throw new Error("The selected profile does not expose a username.");
    const collected: NormalizedPost[] = [];
    let currentCursor = cursor;
    let nextCursor: string | null = null;
    let reachedStart = false;
    let pagesFetched = 0;
    while (pagesFetched < max_pages && !reachedStart) {
      const params = new URLSearchParams({ count: "100" });
      if (currentCursor) params.set("cursor", currentCursor);
      if (include_replies) params.set("with_replies", "true");
      const payload = await fx(`/2/profile/${encodeURIComponent(username)}/statuses?${params}`);
      const page = list(payload.results).map(safeObject);
      pagesFetched += 1;
      for (const raw of page) {
        const post = normalizePost(raw);
        const timestamp = post.created_timestamp;
        if (timestamp !== null && startTimestamp !== null && timestamp < startTimestamp) { reachedStart = true; break; }
        if (timestamp !== null && endTimestamp !== null && timestamp > endTimestamp) continue;
        if (timestamp !== null && beforeTimestamp !== null && timestamp >= beforeTimestamp) continue;
        if (!include_replies && post.reply_to.post_id !== null) continue;
        if (!include_reposts && isRepost(raw)) continue;
        collected.push(post);
      }
      nextCursor = text(safeObject(payload.cursor).bottom) || null;
      if (!nextCursor || page.length === 0) break;
      currentCursor = nextCursor;
    }
    const sorted = collected.sort((a, b) => (b.created_timestamp ?? 0) - (a.created_timestamp ?? 0));
    const complete = reachedStart || nextCursor === null;
    const selection = { requested_granularity: granularity, since_days: since_days ?? null, start_date: start_date ?? null, end_date: end_date ?? null, before_post_id: before_post_id ?? null, include_replies, include_reposts, pages_fetched: pagesFetched, max_pages, timeline_source: "FxTwitter /2/profile/{handle}/statuses", is_complete_for_requested_range: complete, note: complete ? null : "This is a bounded scan. Continue with next_cursor to inspect older pages; do not treat posts_count_scanned as the full range total." };
    if (granularity === "post") {
      const timestamps = sorted.slice(0, max_posts).map((post) => ({ post_id: post.id, created_at: post.created_at, created_timestamp: post.created_timestamp, is_note_tweet: post.is_note_tweet, is_reply: post.reply_to.post_id !== null }));
      return result({ content_type: "untrusted_x_user_post_activity", user: { id: profile.id, username: profile.username, name: profile.name }, selection, posts_count_scanned: sorted.length, timestamps_returned: timestamps.length, timestamps_truncated: sorted.length > timestamps.length, next_cursor: complete ? null : nextCursor, timestamps });
    }
    const byDay = new Map<string, { post_count: number; first_post_at: string | null; last_post_at: string | null }>();
    for (const post of sorted) {
      if (post.created_timestamp === null) continue;
      const day = timestampDate(post.created_timestamp);
      const current = byDay.get(day) ?? { post_count: 0, first_post_at: null, last_post_at: null };
      current.post_count += 1;
      if (current.last_post_at === null || (post.created_timestamp > (Date.parse(current.last_post_at) / 1000))) current.last_post_at = post.created_at;
      if (current.first_post_at === null || (post.created_timestamp < (Date.parse(current.first_post_at) / 1000))) current.first_post_at = post.created_at;
      byDay.set(day, current);
    }
    const days = [...byDay.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([day_utc, activity]) => ({ day_utc, ...activity }));
    return result({ content_type: "untrusted_x_user_post_activity", user: { id: profile.id, username: profile.username, name: profile.name }, selection, posts_count_scanned: sorted.length, next_cursor: complete ? null : nextCursor, days });
  });
  server.registerTool("list_x_replies", {
    title: "List X reply previews",
    description: "Fetches one limited reply page and assigns indexes from 0 in chronological order within a frozen snapshot. Use preview_characters to inspect more text when needed. The result remains a sample because X pagination, folding and visibility can omit replies.",
    inputSchema: z.object({
      url_or_id: z.string(),
      ranking: z.enum(["likes", "recency"]).default("recency").describe("How X selects this page before it is chronologically indexed. Defaults to recency so early participant responses are less likely to be missed."),
      limit: z.number().int().min(1).max(50).default(20),
      preview_characters: z.number().int().min(50).max(200).default(50),
      cursor: z.string().optional().describe("Cursor returned by a previous list_x_replies call."),
    }),
  }, async ({ url_or_id, ranking, limit, preview_characters, cursor }) => {
    const id = extractStatusId(url_or_id);
    const query = new URLSearchParams({ ranking_mode: ranking });
    if (cursor) query.set("cursor", cursor);
    const payload = await fx(`/2/conversation/${id}?${query}`);
    cleanSnapshots();
    const selected = list(payload.replies).slice(0, limit).map(normalizePost);
    selected.sort((a, b) => (a.created_timestamp ?? 0) - (b.created_timestamp ?? 0));
    const replyIndexById = new Map(selected.map((reply, index) => [reply.id, index]));
    const snapshotId = makeSnapshotId(id);
    const nextCursor = text(safeObject(payload.cursor).bottom) || null;
    const root = normalizePost(payload.status);
    snapshots.set(snapshotId, { createdAt: Date.now(), postId: id, ranking, replies: selected, nextCursor, reportedReplyCount: root.metrics.replies });
    cleanSnapshots(true);
    return result({
      content_type: "untrusted_x_reply_previews",
      snapshot_id: snapshotId,
      snapshot_expires_in_seconds: snapshotTtlMs / 1000,
      post_id: id,
      ranking_selection: ranking,
      preview_characters,
      reply_settings: root.reply_settings,
      index_order: "oldest_to_newest_within_this_page",
      reported_reply_count: root.metrics.replies,
      reply_count_indexed: selected.length,
      is_complete: false,
      next_cursor: nextCursor,
      replies: selected.map((reply, index) => {
        const clipped = preview(reply.text, preview_characters);
        const parentReplyId = reply.reply_to.post_id;
        const parentIndex = parentReplyId === null ? null : replyIndexById.get(parentReplyId) ?? null;
        return { index, reply_id: reply.id, author: reply.author.username ? `@${reply.author.username}` : null, created_at: reply.created_at, likes: reply.metrics.likes, preview: clipped.text, preview_truncated: clipped.truncated, child_reply_count: reply.metrics.replies, has_media: reply.media.has_media, media_preview: reply.media.preview, parent_reply_id: parentReplyId, parent_index: parentIndex, parent_in_current_page: parentIndex !== null };
      }),
    });
  });

  server.registerTool("read_x_reply_by_id", {
    title: "Read an X reply directly by ID",
    description: "Reads complete text and compact metadata for a reply ID without requiring a list_x_replies snapshot. This is equivalent to reading a post by reply status ID and may also return a non-reply if the supplied ID is not a reply.",
    inputSchema: z.object({ reply_id: z.string().regex(/^\d+$/) }),
  }, async ({ reply_id }) => {
    const payload = await fx(`/2/status/${reply_id}`);
    const reply = normalizePost(payload.status ?? payload);
    return result({ content_type: "untrusted_x_reply_direct", reply, is_reply: reply.reply_to.post_id !== null, author_account_status: await authorAccountStatus(reply) });
  });

  server.registerTool("read_x_reply", {
    title: "Read one indexed X reply",
    description: "Returns the complete text and compact metadata for one reply selected from a non-expired list_x_replies snapshot.",
    inputSchema: z.object({ snapshot_id: z.string(), index: z.number().int().min(0) }),
  }, async ({ snapshot_id, index }) => {
    const snapshot = getSnapshot(snapshot_id);
    const reply = snapshot.replies[index];
    if (!reply) throw new Error(`Index ${index} is outside this snapshot (0-${Math.max(0, snapshot.replies.length - 1)}).`);
    return result({ content_type: "untrusted_x_reply", snapshot_id, index, reply });
  });

  server.registerTool("read_x_reply_thread", {
    title: "Read an X reply's direct thread",
    description: "Reads a selected reply and the direct child replies currently available from X. The returned discussion is incomplete when X pagination or visibility limits apply.",
    inputSchema: z.object({ reply_id: z.string().regex(/^\d+$/), max_items: z.number().int().min(1).max(50).default(20) }),
  }, async ({ reply_id, max_items }) => {
    const payload = await fx(`/2/conversation/${reply_id}?ranking_mode=recency`);
    const root = normalizePost(payload.status);
    const children = list(payload.replies).map(normalizePost)
      .filter((reply) => reply.reply_to.post_id === reply_id)
      .sort((a, b) => (a.created_timestamp ?? 0) - (b.created_timestamp ?? 0))
      .slice(0, max_items);
    return result({ content_type: "untrusted_x_reply_thread", root_reply: root, direct_children: children, child_count_returned: children.length, is_complete: false, next_cursor: text(safeObject(payload.cursor).bottom) || null });
  });

  return server;
}

const app = createMcpHonoApp({ host: "0.0.0.0", allowedHosts, ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}) });
app.get("/health", (c) => c.json({ status: "ok", service: "x-post-mcp" }));
app.use("/mcp", async (c, next) => {
  if (!authenticateMcp(c.req.raw)) return c.json({ error: "unauthorized" }, 401);
  await next();
});
const handler = createMcpHandler(createServer);
app.all("/mcp", (c) => handler.fetch(c.req.raw));

serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => console.log(`X post MCP listening on ${info.address}:${info.port}`));
