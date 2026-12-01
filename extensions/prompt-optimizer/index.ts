// prompt-optimizer extension for OMP (Oh My Pi).
//
// /optimize — rewrite the current editor draft with an LLM in an overlay
// panel. The draft is never touched until you accept the result.
//
// Design contract:
//   - Trigger: /optimize slash command, TUI mode only.
//   - Optimizer model: @smol role via ctx.models.resolve (zero plugin config).
//   - Context: last 3 conversation turns appended to the optimization request.
//   - View: ctx.ui.custom overlay drawn as a rows object (`render(width)`), so
//     it needs no pi-tui components: omp 19 removed them. Versions and the
//     generation in flight live in OptimizeSession (session.ts).
//   - Keys while streaming: interrupt key (Esc) / Ctrl+C cancels the request.
//   - Keys when done: Enter accept, r regenerate, e edit in a dialog,
//     ←/→ switch version, d diff against the original,
//     ↑↓/PgUp/PgDn/Home/End scroll, interrupt key keeps the original.
//   - Result: written to the editor only on accept / edit; never auto-sent.
//   - State: in-memory only; versions live until the panel closes.
//   - Fail fast: empty editor / no model / no auth / busy -> notify and exit.

import { type ApiKey, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionTheme,
  type ExtensionUiHost,
  formatKeyHint,
  type ReadonlySessionManager,
} from "@oh-my-pi/pi-coding-agent";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { renderDiff } from "@oh-my-pi/pi-tui/text/diff";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { diffLines } from "@oh-my-pi/pi-natives";
import { formatDiff, OptimizeSession, type Outcome, runSession } from "./session";

const SYSTEM_PROMPT = `You are a prompt engineering expert. Rewrite the user's draft prompt so an AI coding assistant can execute it precisely.
Rules:
- Clarify intent: turn vague statements into specific, actionable instructions.
- Complete context the user clearly implied (language/stack in use, target environment, constraints) — but NEVER invent requirements the user did not express.
- Structure: use short paragraphs or numbered points for multi-part requests; state the expected output format and acceptance criteria explicitly.
- Remove redundancy, filler, and ambiguity (resolve pronouns using the conversation context when provided).
- Output in the SAME language as the original draft prompt.
- Preserve the user's intent and tone. No moralizing, no meta commentary.
- Output ONLY the rewritten prompt. No preamble, no explanations, no markdown code fences.`;

const MAX_TOKENS = 4096;
const CONTEXT_TURNS = 3;
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const CANCEL = "已取消";
/** Scroll keys: rows to move, or a jump to an end. `#offset` is clamped when the body is drawn. */
const MOVE: Record<string, number | "start" | "end"> = {
  up: -1,
  down: 1,
  pageUp: -10,
  pageDown: 10,
  "shift+up": -5,
  "shift+down": 5,
  home: "start",
  end: "end",
};

// ---------------------------------------------------------------------------
// Conversation context (last N turns)
// ---------------------------------------------------------------------------

/** Extract the last CONTEXT_TURNS user/assistant exchanges as plain text. */
function collectRecentTurns(sessionManager: ReadonlySessionManager): string {
  const branch = sessionManager.getBranch();
  const parts: string[] = [];
  let turns = 0;
  for (let i = branch.length - 1; i >= 0 && turns < CONTEXT_TURNS; i--) {
    const entry = branch[i];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text =
      typeof message.content === "string"
        ? message.content
        : message.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
    if (!text.trim()) continue;
    if (message.role === "user") turns++;
    parts.push(
      `${message.role === "user" ? "User" : "Assistant"}: ${text.length > 2000 ? `${text.slice(0, 2000)}…` : text}`,
    );
  }
  // Restore chronological order.
  parts.reverse();
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

/** Run one optimization pass and return the full rewritten prompt. Throws on failure or abort. */
async function generate(
  original: string,
  contextBlock: string,
  model: Model,
  apiKey: ApiKey,
  signal: AbortSignal,
  onText: (text: string) => void,
): Promise<string> {
  const stream = streamSimple(
    model,
    {
      systemPrompt: [SYSTEM_PROMPT],
      messages: [
        {
          role: "user",
          content: `Rewrite the following draft prompt according to your instructions.${contextBlock}\n\n<draft-prompt>\n${original}\n</draft-prompt>`,
          timestamp: Date.now(),
        },
      ],
    },
    { apiKey, maxTokens: MAX_TOKENS, disableReasoning: true, signal },
  );

  // Esc must end the wait even if the provider keeps the stream open after abort.
  const { promise: aborted, reject: rejectAborted } = Promise.withResolvers<never>();
  signal.addEventListener("abort", () => rejectAborted(new Error(CANCEL)), { once: true });
  let streamed = "";
  const consume = (async () => {
    for await (const event of stream) {
      if (event.type === "text_delta") {
        streamed += event.delta;
        onText(streamed);
      }
    }
  })();
  await Promise.race([consume, aborted]);
  if (signal.aborted) throw new Error(CANCEL);
  const result = await stream.result();
  if (result.stopReason === "error") throw new Error(result.errorMessage || "优化模型返回错误");

  const finalText =
    streamed.trim() ||
    result.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
      .trim();
  if (!finalText) throw new Error("优化模型未返回内容");
  return finalText;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type Phase = "streaming" | "error" | "done";

interface ViewHost {
  ui: ExtensionUiHost;
  theme: ExtensionTheme;
  /** Canonical key ids that cancel (the user's interrupt binding, plus Ctrl+C). */
  cancelKeys: readonly string[];
  timers: Pick<ExtensionContext, "setInterval" | "clearTimer">;
  done(outcome: Outcome): void;
}

/** The overlay: a rows object omp draws as a canvas, repainted on requestRender(). */
class OptimizerView {
  readonly #session: OptimizeSession;
  readonly #label: string;
  readonly #host: ViewHost;
  #diff = false;
  #diffText = "";
  #frame = 0;
  #timer: ReturnType<ExtensionContext["setInterval"]> | undefined;
  #offset = 0;

  constructor(session: OptimizeSession, label: string, host: ViewHost) {
    this.#session = session;
    this.#label = label;
    this.#host = host;
    session.onChange = () => this.#sync();
    this.#sync();
  }

  #sync(): void {
    const phase = this.#phase();
    const timer = this.#timer !== undefined;
    if (phase === "streaming" && !timer) {
      this.#timer = this.#host.timers.setInterval(() => {
        this.#frame = (this.#frame + 1) % FRAMES.length;
        this.#host.ui.requestRender();
      }, 120);
    } else if (phase !== "streaming" && timer) {
      this.#host.timers.clearTimer(this.#timer);
      this.#timer = undefined;
    }
    this.#diffText =
      phase === "done" && this.#diff ? formatDiff(diffLines(this.#session.original, this.#session.text)) : "";
    this.#host.ui.requestRender();
  }

  #phase(): Phase {
    if (this.#session.streaming) return "streaming";
    return this.#session.candidates.length === 0 ? "error" : "done";
  }

  #version(): string {
    const { candidates, index } = this.#session;
    return candidates.length > 1 && !this.#session.streaming ? ` v${index + 1}/${candidates.length}` : "";
  }

  render(width: number): string[] {
    const { theme } = this.#host;
    const phase = this.#phase();
    const session = this.#session;
    const quote = (text: string) => theme.fg("muted", text);

    const glyph =
      phase === "streaming"
        ? `${theme.fg("accent", FRAMES[this.#frame])} `
        : phase === "error"
          ? `${theme.fg("error", "✗")} `
          : `${theme.fg("success", "✓")} `;
    const title =
      phase === "streaming"
        ? `${glyph}优化中${this.#version()} · ${this.#label}`
        : phase === "error"
          ? `${glyph}优化失败 · ${this.#label}`
          : `${glyph}已生成${this.#version()} · ${this.#label}`;

    const body: string[] =
      phase === "error"
        ? wrap(theme.fg("error", session.error), width)
        : this.#diffText
          ? renderDiff(this.#diffText, { theme })
          : session.text
            ? renderMarkdown(session.text, width, { theme, stream: phase === "streaming" })
            : [theme.fg("dim", "等待模型输出…")];

    const footer = this.#footer(phase);
    // Keep the panel inside the terminal: title, two rules, footer rows.
    const room = Math.max(3, this.#host.ui.size().rows - 3 - footer.length);
    const maxOffset = Math.max(0, body.length - room);
    const offset = phase === "streaming" ? maxOffset : Math.min(Math.max(this.#offset, 0), maxOffset);
    this.#offset = offset;

    return [
      truncate(title, width),
      quote("─".repeat(width)),
      ...body.slice(offset, offset + room),
      quote("─".repeat(width)),
      ...footer,
    ];
  }

  #footer(phase: Phase): string[] {
    const esc = this.#keyLabel();
    if (phase === "streaming") return [this.#host.theme.fg("muted", `${esc} 取消 · ↑↓ 滚动`)];
    if (phase === "error") return [this.#host.theme.fg("muted", `${formatKeyHint("r")} 重试 · ${esc} 关闭`)];
    const actions = [
      `${formatKeyHint("enter")} 接受`,
      `${formatKeyHint("r")} 再生成`,
      `${formatKeyHint("e")} 编辑`,
      ...(this.#session.candidates.length > 1 ? ["←→ 切换版本"] : []),
      `${formatKeyHint("d")} ${this.#diff ? "看全文" : "对比原文"}`,
      "↑↓ 滚动",
      `${esc} 保留原文`,
    ];
    const line = this.#host.theme.fg("muted", actions.join(" · "));
    // A failed regeneration keeps the selected version; say why nothing changed.
    const error = this.#session.error;
    return error ? [this.#host.theme.fg("error", `✗ ${error}`), line] : [line];
  }

  #keyLabel(): string {
    const key = this.#host.cancelKeys[0];
    return key === undefined ? "Esc" : formatKeyHint(key);
  }

  handleInput(data: string): void {
    const key = decodeKey(data, { kitty: false, backspaceIsCtrl: true });
    if (!key) return;
    const id = key.id;
    const session = this.#session;
    const phase = this.#phase();
    const cancel = this.#host.cancelKeys.includes(id);
    if (phase === "streaming") {
      if (cancel) {
        session.cancel();
        if (session.candidates.length === 0) this.#host.done(undefined);
      } else this.#scroll(id);
      return;
    }
    if (cancel) {
      this.#host.done(undefined);
      return;
    }
    if (id === "r") {
      this.#diff = false;
      this.#offset = 0;
      void session.generate();
      return;
    }
    if (phase === "error") {
      if (id === "enter") this.#host.done(undefined);
      return;
    }
    if (id === "enter") {
      this.#host.done({ kind: "accept", text: session.text });
      return;
    }
    if (id === "e") {
      this.#host.done({ kind: "edit", text: session.text });
      return;
    }
    if (id === "d") {
      this.#diff = !this.#diff;
      this.#offset = 0;
      this.#sync();
      return;
    }
    if (id === "left" || id === "right") {
      this.#offset = 0;
      session.select(id === "left" ? -1 : 1);
      return;
    }
    this.#scroll(id);
  }

  #scroll(id: string): void {
    const move = MOVE[id];
    if (move === undefined) return;
    this.#offset = move === "start" ? 0 : move === "end" ? Number.MAX_SAFE_INTEGER : this.#offset + move;
    this.#host.ui.requestRender();
  }

  dispose(): void {
    if (this.#timer !== undefined) this.#host.timers.clearTimer(this.#timer);
    this.#timer = undefined;
    this.#session.cancel();
    this.#session.onChange = undefined;
  }
}

// ---------------------------------------------------------------------------
// Extension entry
// ---------------------------------------------------------------------------

export default function promptOptimizer(pi: ExtensionAPI): void {
  pi.setLabel("Prompt Optimizer");
  let optimizing = false;

  const runOptimize = async (ctx: ExtensionCommandContext, argText: string): Promise<void> => {
    // RPC/print hosts resolve custom() at once, which would read as a silent cancel.
    if (ctx.mode !== "tui") {
      ctx.ui.notify("/optimize 仅支持交互式终端（TUI）", "warning");
      return;
    }

    const draft = argText || ctx.ui.getEditorText().trim();
    if (!draft) {
      ctx.ui.notify("用法：/optimize <要优化的提示词>（或在输入框写下内容后运行）", "warning");
      return;
    }
    if (!ctx.isIdle()) {
      ctx.ui.notify("请等待当前回复完成后再优化", "warning");
      return;
    }

    // Optimizer model: @smol role, fall back to the first available model.
    const model = ctx.models.resolve("@smol") ?? ctx.models.list()[0];
    if (!model) {
      ctx.ui.notify("没有可用的优化模型（@smol 未配置且无已认证模型）", "error");
      return;
    }
    const modelLabel = `${model.provider}/${model.id}`;
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
      ctx.ui.notify(`优化模型 ${modelLabel} 没有可用凭据`, "error");
      return;
    }
    const apiKey = ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId());

    const turns = collectRecentTurns(ctx.sessionManager);
    const contextBlock = turns ? `\n\n<recent-conversation>\n${turns}\n</recent-conversation>` : "";
    const session = new OptimizeSession(draft, (onText, signal) =>
      generate(draft, contextBlock, model, apiKey, signal, onText),
    );

    const final = await runSession(session, {
      show: () =>
        ctx.ui.custom<Outcome>(
          (ui, theme, keybindings, done) =>
            new OptimizerView(session, modelLabel, {
              ui,
              theme,
              cancelKeys: [...new Set([...keybindings.keysFor("app.interrupt"), "ctrl+c"])],
              timers: ctx,
              done,
            }),
          { overlay: true },
        ),
      edit: (text) => ctx.ui.editor("编辑优化结果 · 保存写入输入框，取消返回面板", text),
    });

    // `/optimize <text>` clears the editor before we run, so every exit writes something back.
    ctx.ui.setEditorText(final ?? draft);
  };

  pi.registerCommand("optimize", {
    description: "Optimize the current editor prompt with an LLM (pass text as argument, or run with an empty editor)",
    handler: async (args, ctx) => {
      if (optimizing) {
        ctx.ui.notify("正在优化中：按 Esc 取消", "warning");
        return;
      }
      optimizing = true;
      try {
        await runOptimize(ctx, args.trim());
      } finally {
        optimizing = false;
      }
    },
  });
}
