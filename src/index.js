const DEFAULT_WEBHOOK_PATH = "/telegram/webhook";
const DEFAULT_DEDUPE_TTL_SECONDS = 60 * 60 * 24 * 7;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return jsonResponse({
        ok: true,
        service: "telegram-channel-forwarder",
        webhook_path: env.TELEGRAM_WEBHOOK_PATH || DEFAULT_WEBHOOK_PATH,
        source_channel_id: env.SOURCE_CHANNEL_ID || null,
        target_count: parseChatList(env.TARGET_CHANNEL_IDS).length,
        forward_mode: normalizeForwardMode(env.FORWARD_MODE),
        dedupe_enabled: Boolean(env.FORWARD_STATE),
      });
    }

    const webhookPath = env.TELEGRAM_WEBHOOK_PATH || DEFAULT_WEBHOOK_PATH;
    if (request.method === "POST" && url.pathname === webhookPath) {
      return handleTelegramWebhook(request, env);
    }

    return jsonResponse(
      {
        ok: false,
        error: "Not found",
      },
      404,
    );
  },
};

async function handleTelegramWebhook(request, env) {
  const secretToken = env.TELEGRAM_WEBHOOK_SECRET;
  if (secretToken) {
    const providedToken = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (providedToken !== secretToken) {
      return jsonResponse({ ok: false, error: "Unauthorized webhook request" }, 401);
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const post =
    update.channel_post ||
    (parseBoolean(env.FORWARD_EDITED_POSTS) ? update.edited_channel_post : null);

  if (!post) {
    return jsonResponse({
      ok: true,
      ignored: true,
      reason: "Update does not contain a supported channel post",
    });
  }

  const sourceChannelId = String(env.SOURCE_CHANNEL_ID || "").trim();
  if (!sourceChannelId) {
    return jsonResponse({ ok: false, error: "SOURCE_CHANNEL_ID is required" }, 500);
  }

  if (String(post.chat?.id) !== sourceChannelId) {
    return jsonResponse({
      ok: true,
      ignored: true,
      reason: "Channel post is from a different source channel",
      received_channel_id: String(post.chat?.id ?? ""),
    });
  }

  const targetChannelIds = parseChatList(env.TARGET_CHANNEL_IDS).filter(
    (channelId) => channelId !== sourceChannelId,
  );

  if (targetChannelIds.length === 0) {
    return jsonResponse({ ok: false, error: "TARGET_CHANNEL_IDS is required" }, 500);
  }

  const botToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!botToken) {
    return jsonResponse({ ok: false, error: "TELEGRAM_BOT_TOKEN is required" }, 500);
  }

  const forwardMode = normalizeForwardMode(env.FORWARD_MODE);
  const basePayload = {
    from_chat_id: sourceChannelId,
    message_id: post.message_id,
    disable_notification: parseBoolean(env.DISABLE_NOTIFICATION),
    protect_content: parseBoolean(env.PROTECT_CONTENT),
  };

  const successes = [];
  const failures = [];

  for (const targetChannelId of targetChannelIds) {
    try {
      const dedupeKey = buildDedupeKey(post, targetChannelId);
      if (await hasAlreadyForwarded(env, dedupeKey)) {
        successes.push({
          target_channel_id: targetChannelId,
          skipped: true,
          reason: "Already forwarded",
        });
        continue;
      }

      const methodName = forwardMode === "forward" ? "forwardMessage" : "copyMessage";
      const result = await callTelegramApi(botToken, methodName, {
        ...basePayload,
        chat_id: targetChannelId,
      });

      await markForwarded(env, dedupeKey);
      successes.push({
        target_channel_id: targetChannelId,
        skipped: false,
        telegram_result: result,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown forwarding error";
      console.error("Forwarding failed", {
        source_channel_id: sourceChannelId,
        target_channel_id: targetChannelId,
        message_id: post.message_id,
        error: message,
      });
      failures.push({
        target_channel_id: targetChannelId,
        error: message,
      });
    }
  }

  if (failures.length === 0) {
    return jsonResponse({
      ok: true,
      forwarded_count: successes.length,
      failed_count: 0,
      results: successes,
    });
  }

  if (env.FORWARD_STATE) {
    return jsonResponse(
      {
        ok: false,
        error: "Some target channel deliveries failed and will be retried by Telegram",
        forwarded_count: successes.length,
        failed_count: failures.length,
        results: successes,
        failures,
      },
      500,
    );
  }

  return jsonResponse({
    ok: true,
    warning:
      "Some target deliveries failed. Configure a KV binding named FORWARD_STATE if you want safe per-target retries.",
    forwarded_count: successes.length,
    failed_count: failures.length,
    results: successes,
    failures,
  });
}

function parseChatList(value) {
  return String(value || "")
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseBoolean(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function normalizeForwardMode(value) {
  return String(value || "copy").trim().toLowerCase() === "forward" ? "forward" : "copy";
}

async function callTelegramApi(botToken, methodName, payload) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${methodName}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const data = await response.json();
  if (!response.ok || !data.ok) {
    const description = data?.description || `Telegram API request failed with ${response.status}`;
    throw new Error(description);
  }

  return data.result;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function buildDedupeKey(post, targetChannelId) {
  return `delivery:${post.chat.id}:${post.message_id}:${targetChannelId}`;
}

async function hasAlreadyForwarded(env, dedupeKey) {
  if (!env.FORWARD_STATE) {
    return false;
  }

  return (await env.FORWARD_STATE.get(dedupeKey)) === "1";
}

async function markForwarded(env, dedupeKey) {
  if (!env.FORWARD_STATE) {
    return;
  }

  const expirationTtl = Number.parseInt(env.DEDUPE_TTL_SECONDS || "", 10);
  await env.FORWARD_STATE.put(dedupeKey, "1", {
    expirationTtl: Number.isFinite(expirationTtl)
      ? expirationTtl
      : DEFAULT_DEDUPE_TTL_SECONDS,
  });
}
