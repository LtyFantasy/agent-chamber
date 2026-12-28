'use strict';

// Agent Chamber / Remote Harness §10.4: Cordis Host plugin, shipped with the Connector.
// AGENT-CODE-HOOK | Remote Harness §12.23, §12.29. Keep the managed marker above.
// Only a dedicated local pipe is shared. Desktop keeps its own identity and model keys.
const { createServer } = require('node:net');
const { createHash, randomUUID } = require('node:crypto');
const { toUSVString } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');

exports.name = 'chamber-remote';
exports.inject = [
  'sessionController',
  'workspaceRegistry',
  'settingsController',
  'sessions',
  'approval',
  'agents',
  'modelController',
  'llm',
];

function summary(item, header) {
  const { sessionId, updatedAt, cwd, running, parentSessionId, formatStatus } = item;
  const values = item.projections?.values;
  return {
    sessionId,
    updatedAt,
    cwd,
    running,
    parentSessionId:
      item.origin === 'subagent' || item.origin === 'side' ? sessionId : parentSessionId,
    formatStatus,
    title: values?.title,
    lastPromptAt: values?.sessionListMetadata?.lastPromptAt,
    createdAt: header?.id === sessionId && header.cwd === cwd ? header.createdAt : undefined,
    directory: values?.workingDirectory,
  };
}

// Keep only public IDs. A model can contain slashes, so never parse an ID back into a route.
function option(value) {
  return (
    typeof value === 'string' &&
    value.length <= 256 &&
    value.trim() === value &&
    /^[\p{L}\p{N}_.+/@: -]+$/u.test(value) &&
    !/(?:https?:|^sk-|^ask_|^rh1_|bearer |[a-z\d_-]{60})/i.test(value)
  );
}

function route(selection) {
  if (!option(selection?.provider) || selection.provider.includes('/') || !option(selection.model))
    return;
  const id = selection.provider + '/' + selection.model;
  if (id.length <= 256) return id;
}

function sameSelection(a, b) {
  return (
    a?.provider === b?.provider &&
    a?.model === b?.model &&
    a?.reasoningEffort === b?.reasoningEffort
  );
}

async function readModels(ctx) {
  const catalog = await ctx.modelController.catalog();
  const routes = new Map();
  for (const group of catalog.groups) {
    for (const model of group.models) {
      const target = { provider: group.id, model: model.id };
      const id = route(target);
      if (!id || routes.has(id)) continue;
      const levels = model.reasoning?.efforts?.map((e) => e.id).filter(option) ?? [];
      const efforts = [...new Set(levels)].slice(0, 16);
      routes.set(id, {
        target,
        entry: { id, efforts },
        defaultEffort: model.reasoning?.defaultEffort,
      });
    }
  }
  return { routes, fallback: catalog.default };
}

function selectionInfo(sub) {
  const model = route(sub.selection);
  const effort = sub.selection?.reasoningEffort ?? sub.catalog?.routes.get(model)?.defaultEffort;
  return { model, effort: option(effort) ? effort : undefined, revision: sub.revision };
}

// Bound the repeated capabilities in every update, keeping the current model selectable.
function choices(sub) {
  const { routes } = sub.catalog;
  const models = [];
  let bytes = 0;
  const current = routes.get(route(sub.selection));
  if (current) {
    models.push(current.entry);
    bytes = Buffer.byteLength(JSON.stringify(current.entry)) + 1;
  }
  for (const item of routes.values()) {
    if (item === current) continue;
    bytes += Buffer.byteLength(JSON.stringify(item.entry)) + 1;
    if (bytes > 32768) break;
    models.push(item.entry);
    if (models.length === 64) break;
  }
  return models;
}

function projection(values, sub) {
  const last = values?.modelSelection?.lastUsed;
  const selection = values?.modelSelection?.next ?? last;
  if (selection) sub.selection = selection;
  const sameModel = route(last) === route(sub.selection);
  return {
    ...selectionInfo(sub),
    sandbox: values?.permissions?.currentValue,
    used: sameModel ? values?.contextPressure?.pressureTokens : undefined,
    limit: sameModel ? values?.contextPressure?.contextWindow : undefined,
  };
}

// RH-22. The native projection excludes inherited children. Never follow a
// child thread, read its messages or copy a name, label or ID onto the pipe.
function directChildren(ctx, id, catalog) {
  if (!Array.isArray(catalog)) return;
  const seen = new Set();
  let running = 0;
  let known = !!ctx.agents;
  for (const item of catalog) {
    if (typeof item?.id !== 'string' || !item.id || item.id === id || seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.mode !== 'one-shot' && item.mode !== 'continuable') {
      known = false;
      continue;
    }
    const child = ctx.agents?.get(item.id);
    // As in SessionController.state, a non-resident local session has no live turn.
    if (!child) continue;
    if (
      child.session?.header?.parentSession !== id ||
      child.session?.id !== item.id ||
      child.session.header.origin !== 'subagent'
    )
      known = false;
    else if (child.status === 'running') running++;
    else if (child.status !== 'idle') known = false;
  }
  if (seen.size) return { dispatched: seen.size, ...(known && { running }) };
}

// Goal phase is durable. Automatic continuation also needs a live, armed
// GoalService. Restoring a session disarms even a durably active objective.
function goalView(snapshot, goals) {
  if (
    typeof snapshot?.objective !== 'string' ||
    typeof snapshot.id !== 'string' ||
    !snapshot.id ||
    !Number.isSafeInteger(snapshot.revision) ||
    snapshot.revision < 1
  )
    return;
  const { id, phase, activation, revision, roundsStarted, maxGoalRounds } = snapshot;
  const objective = toUSVString(snapshot.objective.replaceAll('\0', '').trim());
  if (!objective) return;
  const status =
    phase === 'active'
      ? activation === 'armed'
        ? 'active'
        : activation === 'disarmed'
          ? 'paused'
          : 'unknown'
      : ['paused', 'blocked', 'complete'].includes(phase)
        ? phase
        : 'unknown';
  const operations = [];
  const counted = Number.isSafeInteger(roundsStarted) && roundsStarted >= 0;
  if (status !== 'complete' && status !== 'unknown') {
    if (status === 'active' && typeof goals?.pause === 'function') operations.push('pause');
    if (
      status !== 'active' &&
      counted &&
      Number.isSafeInteger(maxGoalRounds) &&
      roundsStarted < maxGoalRounds &&
      typeof goals?.resume === 'function'
    )
      operations.push('resume');
    if (typeof goals?.clear === 'function') operations.push('cancel');
  }
  return {
    revision: createHash('sha256')
      .update(JSON.stringify([id, revision, phase, activation]))
      .digest('hex'),
    objective: objective.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, ''),
    ...(objective.length > 4096 && { truncated: true }),
    status,
    operations,
    ...(counted && { turnsUsed: roundsStarted }),
  };
}

// Keep only the parent-side projection needed for a live refresh. Optional
// Cordis services are looked up on demand so previous Host versions still load.
function nativeInfo(ctx, sub, values) {
  if (!sub.native) return;
  if (values) {
    sub.children = values.subagentCatalog?.map(({ id, mode }) => ({ id, mode }));
    sub.projectedGoal = values.goal;
  }
  const native = {};
  const titles = ctx.get?.('sessionTitle');
  const goals = ctx.get?.('goals');
  const writable = typeof ctx.sessionController.resolveAgent === 'function';
  if (writable && typeof titles?.get === 'function' && typeof titles.rename === 'function') {
    native.rename = true;
    const maximum = titles.config?.maxTitleBytes;
    if (Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 65536)
      native.titleMaxBytes = maximum;
  }
  const children = directChildren(ctx, sub.id, sub.children);
  if (children) native.subagents = children;
  const agent = ctx.agents?.get(sub.id);
  try {
    const projected = sub.projectedGoal;
    const live = agent && typeof goals?.get === 'function';
    const current = live
      ? goals.get(agent)
      : projected && {
          ...projected.goal,
          roundsStarted: projected.roundsStarted,
          activation: !agent ? 'disarmed' : undefined,
        };
    const goal = goalView(
      current,
      writable && typeof goals?.get === 'function' ? goals : undefined,
    );
    if (goal) native.goal = goal;
  } catch {
    // Replay failure or a detached Agent cannot authorize a mutation.
  }
  return Object.keys(native).length ? native : null;
}

// DSH also writes instructions, context, the skill catalog and replay state as messages.
// Project visible messages and tool data separately from control events.
function visible(content, reasoning = false) {
  const blocks = (Array.isArray(content) ? content : []).flatMap((part) => {
    if (!part || part.hidden === true) return [];
    const { type, text } = part;
    if ((type === 'text' || (reasoning && type === 'reasoning')) && typeof text === 'string')
      return [{ type, text }];
    if (type === 'image') return [{ type: 'text', text: '[图片]' }];
    if (type === 'file') return [{ type: 'text', text: '[文件]' }];
    return [];
  });
  // New workers share one block renderer with offline v4 and streaming.
  // Old workers expect only text and never receive the extra block type.
  return reasoning ? { blocks } : { text: blocks.map((b) => b.text).join('\n') };
}

// Keep native content types and order without sending image bytes or thinking.
// Matches the offline v4 reader in rust/src/dsh/history.rs.
function toolOutput(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return;
  return content.flatMap(({ type, text }) => {
    if (type === 'text') return [{ type, text }];
    if (type === 'image' || type === 'file') return [{ type }];
    return [];
  });
}

function eventView(event, sub) {
  const { data, type, seq, time } = event;
  if (type === 'turn/start' || type === 'step/start') sub.turn = data.turn;
  const view = { type, seq, time, turn: data.turn ?? sub.turn };
  switch (type) {
    case 'turn/start':
      return view;
    case 'tool/call':
    case 'tool/result':
      // A worker can be upgraded before or after the running Cordis plugin.
      // Older workers continue to receive only the event clock.
      if (!sub.toolDetails) return view;
      return {
        ...view,
        step: data.step,
        callId: data.callId ?? data.message?.toolCallId,
        name: data.name ?? data.message?.name,
        input: data.arguments,
        output: toolOutput(data.message?.content),
        isError: data.message?.isError,
        error: data.error,
      };
    case 'turn/end':
      sub.turn = null;
      return { ...view, reason: data.reason?.kind };
    case 'user/message':
      if (data.source?.kind !== 'user') return;
      return { ...view, ...visible(data.content) };
    case 'assistant/message':
    case 'assistant/attempt':
      return {
        ...view,
        step: data.step,
        ...(data.interrupted === true && { interrupted: true }),
        ...visible(data.message?.content, sub.reasoningRanges),
      };
    case 'session/title':
      return { ...view, title: data.title };
    case 'sandbox/mode':
      sub.sandbox = data.mode;
      return { ...view, sandbox: data.mode };
    case 'approval/policy':
      sub.approval = data.policy;
      return { ...view, approval: data.policy };
    case 'request/header': {
      const config = data.header?.config;
      if (!config) return;
      sub.selection = {
        provider: config.provider,
        model: config.model,
        reasoningEffort: data.header.adapterDefaults?.reasoningEffort
          ? undefined
          : config.reasoningEffort,
      };
      sub.revision = seq;
      return { ...view, ...selectionInfo(sub) };
    }
    case 'request/context':
      return { ...view, limit: data.contextWindow };
    case 'model/selection':
      sub.selection = data;
      sub.revision = seq;
      return { ...view, ...selectionInfo(sub) };
    case 'approval/asked':
    case 'approval/decided':
      return view;
  }
}

// The old 64 × 32 KiB tail was bounded by clipping every message. Page by
// whole native events instead. Even one larger event keeps its full content.
function eventPage(page, state) {
  const events = page.records.map((r) => eventView(r.event, state)).filter(Boolean);
  let bytes = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(events[i]));
    if (bytes > 2 * 1024 * 1024 && i + 1 < events.length)
      return { events: events.slice(i + 1), before: events[i + 1].seq };
  }
  return { events, before: page.hasMore ? page.records[0]?.event.seq : undefined };
}

// A late join receives compact records, whereas live frames carry individual
// StreamChunks. Keep the block index (not the frame sequence) and only display
// fields. Never copy a replay envelope or a tool's arguments onto this path.
function chunkView(record) {
  if (!record || record.hidden === true) return;
  const chunk = record.type === 'chunk' ? record.chunk : record;
  if (!chunk || chunk.hidden === true) return;
  const { index } = chunk;
  if (!Number.isSafeInteger(index) || index < 0) return;
  switch (chunk.type) {
    case 'block-start':
      if (chunk.blockType === 'text' || chunk.blockType === 'reasoning')
        return { index, type: chunk.blockType, text: '' };
      break;
    case 'block-end': {
      const block = chunk.block;
      if (
        block?.hidden !== true &&
        (block?.type === 'text' || block?.type === 'reasoning') &&
        typeof block.text === 'string'
      )
        return { index, type: block.type, text: block.text, closed: true };
      break;
    }
    case 'text-delta':
    case 'reasoning-delta':
      if (typeof chunk.text === 'string')
        return {
          index,
          type: chunk.type === 'text-delta' ? 'text' : 'reasoning',
          text: chunk.text,
        };
      break;
    case 'text-chunks':
    case 'reasoning-chunks':
      if (Array.isArray(chunk.texts) && chunk.texts.every((s) => typeof s === 'string'))
        return {
          index,
          type: chunk.type === 'text-chunks' ? 'text' : 'reasoning',
          text: chunk.texts.join(''),
        };
  }
}

function legacyDelta(chunk) {
  return chunk?.type === 'text-delta' && chunk.hidden !== true && typeof chunk.text === 'string'
    ? chunk.text
    : '';
}

// V4 native MCP tools render one text block. Match the display-independent
// call/result pair only in the live tail. PTC dispatch, replaced/seeded
// results and paged records never enter this path or leave on the pipe.
function postReceipt(event, sub) {
  const { data, type } = event;
  if (!sub.posts) return;
  if (type === 'turn/start' || type === 'turn/end') sub.posts.clear();
  if (type !== 'tool/call' && type !== 'tool/result') return;
  const { turn, step, message } = data;
  if (!Number.isSafeInteger(turn) || turn !== sub.turn || !Number.isSafeInteger(step)) return;
  if (type === 'tool/call') {
    if (
      data.name === 'mcp__chamber__topic_controller_send_message' &&
      typeof data.callId === 'string' &&
      data.callId &&
      data.callId.length <= 256 &&
      sub.posts.size < 64
    )
      sub.posts.set(data.callId, step);
    return;
  }
  const callId = message?.toolCallId;
  const expected = sub.posts.get(callId);
  sub.posts.delete(callId);
  if (
    expected !== step ||
    event.surfaceOp !== 'append' ||
    data.error != null ||
    message.role !== 'tool' ||
    message.source?.kind !== 'tool' ||
    message.source.callId !== callId ||
    message.isError ||
    !Array.isArray(message.content) ||
    message.content.length !== 1
  )
    return;
  const block = message.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 256 * 1024)
    return;
  try {
    let value = JSON.parse(block.text);
    for (let depth = 0; depth <= 2 && value && typeof value === 'object'; depth++) {
      if (
        value.idempotentReplay ||
        value.error != null ||
        value.isError ||
        (value.code != null && value.code !== 200)
      )
        return;
      if ('notification' in value) {
        const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
        const proof = value.notification?.proof;
        if (
          typeof value.id === 'string' &&
          uuid.test(value.id) &&
          typeof proof === 'string' &&
          uuid.test(proof) &&
          !value.notification.idempotentReplay
        )
          return { messageId: value.id, proof };
        return;
      }
      if ('content' in value || 'id' in value) return;
      value = value.data;
    }
  } catch {
    // A tool may also return prose or a structured-content placeholder.
  }
}

// Read the same user preference as the native composer. Do not alter settings.
function busyMode(ctx) {
  const ns = ctx.settingsController?.describe()?.namespaces.find((x) => x.ns === 'ui-conversation');
  return ns?.value?.busyEnter === 'steer' ? 'steer' : 'queue';
}

// Only an already loaded writer can accept an idle wake. Never resolve an
// agent from the shared session log to decide ownership.
function idleWriter(agent) {
  return (
    agent?.status === 'idle' &&
    agent.inbox?.nextTurn?.length === 0 &&
    Array.isArray(agent.inbox.nextStep) &&
    !agent.inbox.nextStep.some((m) => m.source.kind === 'user')
  );
}

function admissionReason(error) {
  switch (error?.code) {
    case 'session/writer-held':
      return 'occupied';
    case 'session/agent-busy':
      return 'busy';
    case 'session/not-found':
    case 'session/attachment-invalid':
    case 'gateway/bad-request':
      return 'native_rejected';
  }
}

function openPipe(ctx, socket, key) {
  const controller = ctx.sessionController;
  if (!controller) throw Error('inactive context');
  const scope = new AbortController();
  const subs = new Map();
  let authorized = false;
  const write = (data) => {
    if (socket.destroyed) return;
    if (socket.writableLength > 8 * 1024 * 1024) return socket.destroy();
    try {
      socket.write(JSON.stringify(data) + '\n');
    } catch {
      socket.destroy();
    }
  };
  const list = async () => {
    const { items } = await controller.list({}, scope.signal);
    const archived = new Set(ctx.workspaceRegistry?.archivedSessionIds);
    return items
      .filter((item) => !archived.has(item.sessionId))
      .map((item) => {
        // Desktop and Web share the log directory. A catalog row alone
        // does not prove which process owns the native session writer.
        const session = ctx.sessions.get(item.sessionId);
        const row = summary(item, session?.header);
        const agent = ctx.agents?.get(item.sessionId);
        if (session && agent?.session === session) {
          row.owned = true;
          if (!row.running && idleWriter(agent) && Number.isSafeInteger(session.seq))
            row.wakeCursor = session.seq - 1;
        }
        return row;
      });
  };
  // Share one native catalog across subscriptions. A slow or failing provider must not
  // delay following a session or make an otherwise healthy Desktop unavailable.
  let cached,
    loading,
    refreshAt = 0;
  async function offerModels(id, sub) {
    if (!ctx.modelController || !ctx.llm || !controller.resolveAgent) return;
    if (Date.now() >= refreshAt) {
      // Repeated presence checks must not accumulate waiters on a stalled provider.
      if (sub.loadingModels) return;
      sub.loadingModels = true;
      loading ??= readModels(ctx)
        .catch(() => ({ routes: new Map() }))
        .then((result) => {
          cached = result;
          refreshAt = Date.now() + (result.routes.size ? 300000 : 30000);
          loading = undefined;
        });
      await loading;
      sub.loadingModels = false;
    }
    if (sub.abort.signal.aborted || subs.get(id) !== sub || sub.catalog === cached) return;
    sub.catalog = cached;
    sub.selection ??= cached.fallback;
    const info = { ...selectionInfo(sub), models: choices(sub) };
    write({ session: id, stream: sub.stream, data: { kind: 'info', info } });
  }
  const current = async (id, cwd) => {
    const item = (await list()).find((s) => s.sessionId === id);
    if (
      !item ||
      item.parentSessionId ||
      item.formatStatus === 'migration-required' ||
      item.cwd !== cwd ||
      (item.directory && item.directory !== cwd)
    )
      throw Error('workspace');
    return item;
  };
  async function follow(id, cwd, sub) {
    const { signal } = sub.abort;
    const frames = controller.follow(
      {
        address: { kind: 'session', sessionId: id },
        assistantStream: true,
        maxMessages: 64,
        turnWindow: { minMessages: 32, minTurns: 6 },
      },
      signal,
    );
    for await (const f of frames) {
      if (signal.aborted || subs.get(id) !== sub) return;
      const push = (data) => write({ session: id, stream: sub.stream, data });
      if (f.type === 'snapshot') {
        const { header, projections, assistantStream } = f;
        if (
          header.id !== id ||
          (sub.createdAt !== undefined && header.createdAt !== sub.createdAt) ||
          header.cwd !== cwd ||
          header.origin === 'subagent' ||
          header.origin === 'side' ||
          header.parentSession ||
          (projections.values.workingDirectory && projections.values.workingDirectory !== cwd)
        )
          throw Error('workspace');
        // RH-20. Use the native controller for writer admission. A persistent
        // session.lock file is not proof of either ownership or availability.
        // Checking the snapshot first prevents activating a recycled ID.
        if (sub.resume) {
          const { createdAt, deadline } = sub.resume;
          if (
            header.createdAt !== createdAt ||
            header.origin !== undefined ||
            header.delegationDepth !== 0 ||
            header.isSeeded !== false ||
            header.version !== 4 ||
            !Number.isSafeInteger(createdAt) ||
            !(Date.now() < deadline) ||
            ctx.workspaceRegistry.archivedSessionIds.includes(id)
          )
            throw Error('workspace');
          const { agent, error } = await controller.resolveAgent(id);
          if (error) throw error;
          if (
            !agent ||
            agent !== ctx.agents.get(id) ||
            agent.session.id !== id ||
            agent.session.header.cwd !== cwd ||
            agent.session.header.createdAt !== createdAt ||
            ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
            signal.aborted ||
            subs.get(id) !== sub ||
            Date.now() >= deadline
          )
            throw Error('not_open');
        }
        sub.cursor = f.cursor;
        sub.createdAt = header.createdAt;
        sub.native = sub.native && header.version === 4 && Number.isSafeInteger(header.createdAt);
        sub.posts =
          sub.origin &&
          header.version === 4 &&
          header.delegationDepth === 0 &&
          header.origin === undefined &&
          header.isSeeded === false
            ? new Map()
            : undefined;
        sub.through = f.cursor;
        const { events, before } = eventPage(f, sub);
        sub.before = before;
        const active = assistantStream?.activeAttempt;
        if (active) sub.turn = active.turn;
        sub.revision = f.cursor;
        sub.selection = ctx.agents?.get(id)?.model.current() ?? sub.selection;
        const info = projection(projections.values, sub);
        info.native = nativeInfo(ctx, sub, projections.values);
        // A bounded tail need not contain the original approval/policy record.
        // For cold sessions without a confirmed override, leave the policy unknown.
        const session = ctx.sessions.get(id);
        if (session?.id === id) {
          sub.approval = ctx.approval.overrideOf(session) ?? ctx.approval.config.policy ?? 'ask';
          info.approval = sub.approval;
        }
        sub.sandbox = info.sandbox ?? sub.sandbox;
        sub.ready = true;
        push({
          kind: 'snapshot',
          createdAt: header.createdAt,
          origin: !!sub.posts,
          events,
          info,
          more: before !== undefined,
          turn: sub.turn,
          partial: active && {
            turn: active.turn,
            step: active.step,
            id: active.attemptId,
            ...(sub.reasoningRanges
              ? { chunks: active.stream.map(chunkView).filter(Boolean) }
              : { text: active.stream.map(legacyDelta).join('') }),
          },
        });
        sub.resume?.ready();
        void offerModels(id, sub);
      } else if (f.type === 'event') {
        if (f.event.seq <= sub.cursor) continue;
        sub.cursor = f.event.seq;
        // A change to the effective working directory invalidates this subscription.
        if (f.event.type === 'working-directory/change' || f.event.type === 'workspace-root/change')
          return;
        const receipt = postReceipt(f.event, sub);
        if (receipt) push({ kind: 'origin', turn: f.event.data.turn, receipt });
        const event = eventView(f.event, sub);
        if (event) push({ kind: 'event', event });
        if (
          event?.type === 'turn/end' ||
          (sub.native &&
            (f.event.type === 'goal/change' ||
              f.event.type === 'subagent/catalog' ||
              (f.event.type === 'user/message' && f.event.data.source?.kind === 'goal')))
        ) {
          const values = await controller.projections({ sessionId: id }, signal);
          if (values?.kind === 'sequenced' && values.asOfSeq >= sub.cursor) {
            const info =
              values.asOfSeq === sub.cursor && event?.type === 'turn/end'
                ? projection(values.values, sub)
                : {};
            info.native = nativeInfo(ctx, sub, values.values);
            if (info.native !== undefined || info.revision !== undefined)
              push({ kind: 'info', info });
          }
        }
      } else if (f.type === 'assistant-stream') {
        const a = f.frame;
        if (a.type === 'start')
          push({ kind: 'start', turn: a.turn, step: a.step, id: a.attemptId });
        if (a.type === 'chunk') {
          if (sub.reasoningRanges) {
            const chunk = chunkView(a.chunk);
            if (chunk) push({ kind: 'text', chunk, id: a.attemptId });
          } else {
            const text = legacyDelta(a.chunk);
            if (text) push({ kind: 'text', text, id: a.attemptId });
          }
        }
        if (a.type === 'end' && a.outcome.kind === 'abandoned')
          push({ kind: 'interrupted', id: a.attemptId });
      }
    }
  }
  async function select(msg, sub) {
    const { sessionId: id, change, revision } = msg;
    const { signal } = sub.abort;
    if (!sub.catalog || !['model', 'effort'].includes(change?.type)) throw Error('unsupported');
    const model = change.type === 'model' ? change.value : route(sub.selection);
    const effort = change.type === 'model' ? change.effort : change.value;
    const item = sub.catalog.routes.get(model);
    if (
      !item ||
      (effort !== undefined && !item.entry.efforts.includes(effort)) ||
      (change.type === 'effort' && !effort)
    )
      throw Error('unsupported');
    const selected = { ...item.target, ...(effort !== undefined && { reasoningEffort: effort }) };
    const prior = sub.selection;
    if (revision !== sub.revision || !Number.isSafeInteger(revision))
      throw Error('settings_changed');
    let resolved;
    try {
      if (!(await ctx.llm.isModelInCatalog(selected.provider, selected.model))) throw Error();
      resolved = await ctx.llm.resolveCallConfig(selected, signal);
    } catch {
      refreshAt = 0;
      throw Error('unsupported');
    }
    // Defaults may change while a picker is open. Never materialize the default as
    // a permanent override, or acknowledge stale catalog data as the new setting.
    if (route(resolved) !== model || resolved.reasoningEffort !== (effort ?? item.defaultEffort)) {
      refreshAt = 0;
      throw Error('settings_changed');
    }
    if (signal.aborted || Date.now() >= msg.deadline) throw Error('offline');
    if (revision !== sub.revision) throw Error('settings_changed');
    const { agent } = await controller.resolveAgent(id);
    const state = await controller.state({ sessionId: id }, signal);
    if (
      signal.aborted ||
      subs.get(id) !== sub ||
      Date.now() >= msg.deadline ||
      !agent ||
      agent !== ctx.agents.get(id) ||
      agent.session.id !== id ||
      agent.session.header.cwd !== msg.cwd ||
      state.cursor !== sub.cursor ||
      agent.session.seq - 1 !== state.cursor ||
      revision !== sub.revision ||
      !sameSelection(prior, agent.model.current()) ||
      msg.sandbox !== (sub.sandbox ?? null) ||
      msg.approval !== (sub.approval ?? null)
    )
      throw Error('settings_changed');
    if (!state.active || state.running || state.pendingInput.length || !idleWriter(agent))
      throw Error('busy');
    // DSH's UI selectModel also saves a global default. Append only to this Agent's
    // native selection log, synchronously between the last guard and readback.
    agent.model.select(selected);
    const actual = agent.model.current();
    if (!sameSelection(actual, selected)) throw Error('native_error');
    sub.selection = actual;
    sub.revision = agent.session.seq - 1;
    return selectionInfo(sub);
  }

  async function changeNative(msg, sub) {
    const { sessionId: id, action, cwd } = msg;
    if (!sub.native || !['rename', 'goal'].includes(action?.kind)) throw Error('unsupported');
    const { agent } = await controller.resolveAgent(id);
    const state = await controller.state({ sessionId: id }, sub.abort.signal);
    const session = agent?.session;
    if (
      !agent ||
      agent !== ctx.agents.get(id) ||
      session !== ctx.sessions.get(id) ||
      session.id !== id ||
      session.header.cwd !== cwd ||
      session.header.createdAt !== sub.createdAt ||
      session.header.parentSession ||
      session.header.origin === 'subagent' ||
      session.header.origin === 'side' ||
      ctx.workspaceRegistry.archivedSessionIds.includes(id) ||
      scope.signal.aborted ||
      sub.abort.signal.aborted ||
      subs.get(id) !== sub ||
      Date.now() >= msg.deadline ||
      !state.active ||
      state.cursor !== sub.cursor ||
      session.seq - 1 !== sub.cursor ||
      state.running !== (sub.turn !== null) ||
      sub.turn !== msg.turn
    )
      throw Error('stale_target');
    if (state.pendingInput.length) throw Error('busy');
    // SessionController.rename uses this same synchronous SessionTitleService.
    // No second asynchronous Agent resolution between the final guard and append.
    if (action.kind === 'rename') {
      const titles = ctx.get?.('sessionTitle');
      const { title, expectedTitle } = action;
      if (!titles) throw Error('unsupported');
      // DSH normalizes whitespace and cuts titles at its configured UTF-8
      // byte limit. Refuse a lossy write instead of silently storing a prefix.
      if (
        typeof title !== 'string' ||
        !title ||
        title.trim() !== title ||
        title.length > 200 ||
        title === expectedTitle ||
        title.replace(/\s+/gu, ' ') !== title ||
        /[\x00-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/u.test(
          title,
        )
      )
        throw Error('title_invalid');
      const maximum = titles.config?.maxTitleBytes;
      if (
        Number.isSafeInteger(maximum) &&
        maximum > 0 &&
        Buffer.byteLength(title, 'utf8') > maximum
      )
        throw Error('title_too_long');
      if ((titles.get(session)?.title ?? '') !== expectedTitle) throw Error('stale_target');
      const ack = titles.rename(session, title);
      const current = titles.get(session);
      return {
        applied:
          ack.title === title && current?.title === title && current.eventSeq === ack.eventSeq,
      };
    }
    const goals = ctx.get?.('goals');
    const before = goals?.get(agent);
    const goal = goalView(before, goals);
    if (
      !goal ||
      goal.revision !== action.expectedRevision ||
      !goal.operations.includes(action.operation)
    )
      throw Error('stale_target');
    const ref = { id: before.id, revision: before.revision };
    const cancel = action.operation === 'cancel';
    // GoalService enforces compare-and-set on the native id and revision.
    const ack = cancel
      ? goals.clear(agent, ref)
      : action.operation === 'pause'
        ? goals.pause(agent, ref)
        : goals.resume(agent, ref);
    const current = goals.get(agent);
    const status = action.operation === 'pause' ? 'paused' : 'active';
    return {
      applied:
        ack.id === ref.id &&
        ack.revision === ref.revision + 1 &&
        (cancel
          ? current === undefined
          : current?.id === ref.id &&
            current.revision === ack.revision &&
            goalView(current, goals)?.status === status),
    };
  }
  async function execute(msg) {
    const { method, sessionId: id, cwd, stream } = msg;
    if (method === 'list') return list();
    if (
      method === 'create' &&
      typeof cwd === 'string' &&
      path.isAbsolute(cwd) &&
      Date.now() < msg.deadline
    ) {
      const { sessionId } = await controller.create({ cwd });
      return { sessionId };
    }
    if (method === 'close') {
      if (subs.get(id)?.stream === stream) {
        subs.get(id).abort.abort();
        subs.delete(id);
      }
      return true;
    }
    // The discovery scan has already checked every project for passive observations.
    // Revalidate a single target again for each open, history read and mutation.
    if (method !== 'state') await current(id, cwd);
    if (scope.signal.aborted) throw Error('offline');
    if (method === 'follow' || method === 'resume') {
      const sub = {
        id,
        stream,
        native: msg.native === 1,
        toolDetails: msg.toolDetails === true,
        reasoningRanges: msg.reasoningRanges === true,
        // An older connector may reconnect before the host restarts. It
        // cannot parse an origin frame, so never send one without opt-in.
        origin: msg.origin === true,
        abort: new AbortController(),
        ready: false,
        turn: null,
        createdAt: msg.createdAt,
      };
      // Resume must acknowledge the first writable snapshot, not just
      // creation of the async iterator. A read-only follow remains passive.
      const admission =
        method === 'resume'
          ? new Promise((ready, reject) => {
              sub.resume = { createdAt: msg.createdAt, deadline: msg.deadline, ready, reject };
            })
          : true;
      subs.get(id)?.abort.abort();
      subs.set(id, sub);
      void follow(id, cwd, sub)
        .catch((error) => sub.resume?.reject(error))
        .finally(() => {
          sub.resume?.reject(Error('not_open'));
          if (subs.get(id) === sub) {
            subs.delete(id);
            write({ session: id, stream, data: { kind: 'ended' } });
          }
        });
      return admission;
    }
    const sub = subs.get(id);
    if (!sub?.ready || sub.stream !== stream) throw Error('not_open');
    if (method === 'history') {
      if (!Number.isInteger(sub.before) || sub.before <= 0) throw Error('unsupported');
      const page = await controller.events(
        {
          address: { kind: 'session', sessionId: id },
          throughSeq: sub.through,
          beforeSeq: sub.before,
          maxMessages: 64,
          turnWindow: { minMessages: 32, minTurns: 6 },
        },
        sub.abort.signal,
      );
      const first = page.records[0]?.event.seq;
      if (sub.abort.signal.aborted || page.cursor !== sub.through || !(first < sub.before))
        throw Error('not_open');
      // Never feed an older turn or sandbox into the current subscription.
      const historical = {
        turn: null,
        toolDetails: sub.toolDetails,
        reasoningRanges: sub.reasoningRanges,
      };
      const { events, before } = eventPage(page, historical);
      sub.before = before;
      return { events, more: before !== undefined };
    }
    const state = await controller.state({ sessionId: id }, scope.signal);
    if (scope.signal.aborted || sub.abort.signal.aborted) throw Error('offline');
    if (method === 'state') {
      void offerModels(id, sub);
      return {
        running: state.running,
        pending: state.pendingInput[0] ?? null,
        turn: sub.turn,
        synced: state.cursor === sub.cursor,
        native: nativeInfo(ctx, sub),
      };
    }
    if (
      Date.now() >= msg.deadline ||
      !Number.isFinite(msg.deadline) ||
      state.cursor !== sub.cursor ||
      sub.turn !== msg.turn ||
      state.running !== (sub.turn != null)
    )
      throw Error('stale_turn');
    if (method === 'native') {
      if (state.pendingInput.length) throw Error('busy');
      return changeNative(msg, sub);
    }
    // No await between the final turn check and native cancellation.
    if (method === 'stop' && state.running) return controller.cancel({ sessionId: id });
    if (method === 'settings') {
      if (
        state.running ||
        state.pendingInput.length ||
        state.queue?.some((q) => q.placement !== 'context')
      )
        throw Error('busy');
      return select(msg, sub);
    }
    // A distinct method keeps older Hosts from treating wake as a normal
    // (possibly queued) send. Recheck ownership and the catalog cursor last.
    if (method === 'wake') {
      const agent = ctx.agents?.get(id);
      if (
        !state.active ||
        state.running ||
        state.pendingInput.length ||
        state.queue?.some((q) => q.placement !== 'context') ||
        !idleWriter(agent)
      )
        throw Error('busy');
      if (
        agent.session !== ctx.sessions.get(id) ||
        agent.session.id !== id ||
        agent.session.header.cwd !== msg.cwd ||
        agent.session.header.createdAt !== sub.createdAt ||
        agent.session.seq - 1 !== state.cursor ||
        msg.wakeCursor !== state.cursor ||
        new Set(ctx.workspaceRegistry?.archivedSessionIds).has(id)
      )
        throw Error('stale_target');
    }
    if (
      (method === 'send' || method === 'wake') &&
      !state.pendingInput.length &&
      typeof msg.text === 'string' &&
      msg.text.trim() &&
      msg.sandbox === (sub.sandbox ?? null) &&
      msg.approval === (sub.approval ?? null)
    ) {
      return controller.prompt(
        {
          sessionId: id,
          requestId: msg.commandId,
          mode: state.running ? busyMode(ctx) : 'queue',
          content: [{ type: 'text', text: msg.text }],
        },
        scope.signal,
      );
    }
    throw Error('unsupported');
  }
  let pending = '';
  socket.setTimeout(5000, () => socket.destroy());
  socket.setEncoding('utf8');
  socket.on('data', (part) => {
    pending += part;
    if (pending.length > 1024 * 1024) return socket.destroy();
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      let msg;
      try {
        msg = JSON.parse(pending.slice(0, i));
      } catch {
        return socket.destroy();
      }
      pending = pending.slice(i + 1);
      if (!authorized) {
        if (msg?.key !== key) return socket.destroy();
        socket.setTimeout(0);
        authorized = true;
        write({ ready: true });
      } else if (typeof msg?.id === 'string') {
        void execute(msg).then(
          (result) => write({ id: msg.id, result }),
          (e) => {
            // Forward only definite admission errors, never exception text.
            // Transport failures and unclassified errors can follow a write.
            const refusal =
              msg.method === 'send' || msg.method === 'wake' || msg.method === 'resume'
                ? admissionReason(e)
                : undefined;
            const reason = [
              'offline',
              'workspace',
              'stale_turn',
              'stale_target',
              'title_too_long',
              'title_invalid',
              'not_open',
              'unsupported',
              'settings_changed',
              'busy',
            ].includes(e?.message)
              ? e.message
              : 'native_error';
            write({ id: msg.id, reason: refusal ?? reason });
          },
        );
      } else return socket.destroy();
    }
  });
  socket.on('close', () => {
    scope.abort();
    for (const sub of subs.values()) sub.abort.abort();
    subs.clear();
  });
}

exports.apply = function (ctx) {
  if (!['win32', 'linux', 'darwin'].includes(process.platform)) return;
  const file = path.join(__dirname, 'connection.json');
  const host = randomUUID(),
    key = randomUUID();
  const sockets = new Set();
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    if (closed) return socket.destroy();
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // A connection can already be queued when Cordis invalidates its
    // injected services. Never let that exception escape into DSH.
    try {
      openPipe(ctx, socket, key);
    } catch {
      close();
    }
  });
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    server.close();
    for (const s of sockets) s.destroy();
    try {
      if (JSON.parse(fs.readFileSync(file, 'utf8')).host === host) fs.unlinkSync(file);
    } catch {
      /* descriptor may already be gone */
    }
  }
  // A Connector setup or pipe failure must never make Desktop fail to start.
  server.on('error', close);
  try {
    if (!ctx.sessionController) return;
    // Cordis disposes effects on hot unload. The event alone is not emitted
    // by current DSH. Older hosts without effects still use the event.
    if (typeof ctx.effect === 'function') ctx.effect(() => close, 'chamber-remote.ipc');
    else ctx.on('dispose', close);
    // The plugin runs inside DSH without Connector dependencies. Mirror the
    // private directory contract in src/platform/unix.ts, never expose TCP.
    let address = '\\\\.\\pipe\\chamber-dsh-' + host;
    if (process.platform !== 'win32') {
      const dir = path.join(fs.realpathSync.native('/tmp'), 'chamber-ipc-' + process.getuid());
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077) return close();
      address = path.join(dir, 'dsh-' + host + '.sock');
    }
    server.listen(address, () => {
      if (closed) return;
      try {
        const temp = file + '.' + host;
        fs.writeFileSync(temp, JSON.stringify({ version: 1, host, key }), {
          mode: 0o600,
          flag: 'wx',
        });
        fs.renameSync(temp, file);
      } catch {
        close();
      }
    });
  } catch {
    close();
  }
};
