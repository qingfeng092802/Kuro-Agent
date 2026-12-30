import {
  Bar,
  Check,
  Collapse,
  Field,
  Spinner,
  Stage,
  Stream,
  Text,
  Window,
  type Act,
} from "../../stageshow/kit";
import { Clock, FileText, FolderTree, Search } from "lucide-react";
/* QA 三期（方案 2）：按需引入 —— stage.css 仅含 tokens/ground/keycap 基建；
   组件 CSS（window/field/motion）由 kit/index.ts 各组件文件自带。
   旧 stageshow.css 全量聚合器不再引入（省 ~40-60KB 未用样式）。 */
import "../../stageshow/kit/stage.css";
import "./kuro-stage.css";

// Kuro（本地 AI 编程 Agent）的迷你产品照：一次真实任务跑完的样子。
// Beats: 在输入框敲下任务并发送；它落成用户消息；「思考中」亮起；
// 三个工具行逐个执行并打勾；结论逐词流入；绿色的任务完成胶囊带着
// 真实统计落在最后。播放一次；定帧就是收尾。
//
// Real strings: 任务、三个工具行、结论、完成胶囊 —— 7 条，其余是 Bar。

const Q = "修复登录超时的 Bug";
const A =
  "已定位：登录 token 过期后没有触发刷新。已修复会话恢复逻辑，并补上回归测试防止再次出现。";
const A_COMPACT = "已定位：登录 token 过期后未触发刷新，已修复。";

type Tool = { name: string; path: string; icon: "ls" | "read" | "grep" };
const TOOLS: Tool[] = [
  { name: "LS", path: "目录结构", icon: "ls" },
  { name: "READ", path: "auth/session.ts", icon: "read" },
  { name: "GREP", path: "token_refresh", icon: "grep" },
];

type S = {
  draft: string;
  sent: boolean;
  phase: "idle" | "thinking" | "tools" | "answer";
  tools: number;
  toolDone: boolean[];
  words: number;
  pill: boolean;
};

const initial: S = {
  draft: "",
  sent: false,
  phase: "idle",
  tools: 0,
  toolDone: [false, false, false],
  words: 0,
  pill: false,
};

const poster: S = {
  draft: "",
  sent: true,
  phase: "answer",
  tools: TOOLS.length,
  toolDone: [true, true, true],
  words: A.split(" ").length,
  pill: true,
};

async function script(a: Act<S>) {
  const isCompact = a.layout === "compact";
  const answer = isCompact ? A_COMPACT : A;
  const words = answer.split(" ").length;
  if (isCompact) {
    // Embedded Hero compact card skips fake input typing and starts straight from send -> tools -> result
    await a.wait(280);
    a.mark("send");
    a.put({ sent: true, draft: "" });
    await a.wait(320);
  } else {
    await a.wait(700);
    a.mark("type");
    await a.type("draft", Q, { interval: 40 });
    await a.wait(400);
    a.mark("send");
    a.put({ sent: true, draft: "" });
    await a.wait(450);
  }
  a.put({ phase: "thinking" });
  await a.wait(750);
  a.mark("tools");
  a.put({ phase: "tools" });
  // 工具行逐个执行：行先落下（Check 转圈），跑完打勾，再开始下一行
  for (let i = 0; i < TOOLS.length; i++) {
    a.put({ tools: i + 1 });
    await a.wait(420);
    a.put((s) => ({ toolDone: s.toolDone.map((v, j) => (j === i ? true : v)) }));
    await a.wait(260);
  }
  await a.wait(350);
  a.mark("stream");
  a.put({ phase: "answer" });
  for (let i = 1; i <= words; i++) {
    a.put({ words: i });
    await a.wait(42);
  }
  await a.wait(350);
  a.mark("pill");
  a.put({ pill: true });
  await a.wait(3200);
}

const TOOL_ICONS = { ls: FolderTree, read: FileText, grep: Search };

export default function KuroHeroStage() {
  return (
    <Stage
      width={640}
      height={440}
      compact={{ below: 600, width: 348, height: 286 }}
      initial={initial}
      poster={poster}
      script={script}
      accent="#2563EB"
      play="once"
      className="kh"
    >
      {(s, _rect, layout) => (
        <Window title="Kuro · Agent" toolbar={<Clock size={14} className="kh-bar-clock" />} className="kh-win">
          <div className="kh-body">
            <div className="kh-thread">
              {layout !== "compact" && (
              <div className="kh-turn kh-turn--past">
                <Bar w={150} h={30} r={15} tone={1} className="kh-past-q" />
                <Bar w="58%" h={8} r={4} tone={2} />
              </div>
              )}
              {layout === "compact" && !s.sent && (
                <div className="kh-q">
                  <Text>{Q}</Text>
                </div>
              )}
              <Collapse open={s.sent} reveal="drop" from="below">
                <div className="kh-q">
                  <Text>{Q}</Text>
                </div>
              </Collapse>
              <Collapse open={s.phase === "thinking"}>
                <div className="kh-thinking">
                  <Spinner size={13} />
                  <Text className="kh-thinking-label">思考中</Text>
                </div>
              </Collapse>
              {/* 工具行是 Kuro 的招牌内容：真实行、真实文件名，
                  其余交给留白。每行自己的高度展开，下面的内容跟着移动 */}
              <div className="kh-tools" data-on={s.phase === "tools" || s.phase === "answer" || s.pill ? "" : undefined}>
                {TOOLS.slice(0, layout === "compact" ? 2 : 3).map((tool, i) => (
                  <Collapse key={tool.name} open={s.tools > i} reveal="drop" from="below">
                    <div className="kh-tool" data-done={s.toolDone[i] || undefined}>
                      {(() => {
                        const Icon = TOOL_ICONS[tool.icon];
                        return <Icon size={14} strokeWidth={2} className="kh-tool-icon" />;
                      })()}
                      <span className="kh-tool-name">{tool.name}</span>
                      <span className="kh-tool-path">{tool.path}</span>
                      <Check
                        size={13}
                        className="kh-tool-check"
                        pending={!s.toolDone[i]}
                        on={s.toolDone[i]}
                      />
                    </div>
                  </Collapse>
                ))}
              </div>
              <Collapse open={s.phase === "answer"}>
                <div className="kh-a" data-on>
                  <Stream className="kh-stream" text={layout === "compact" ? A_COMPACT : A} count={s.words} />
                </div>
              </Collapse>
              <Collapse open={s.pill} reveal="drop" from="below" className="kh-pill-collapse">
                <div className="kh-pill">
                  <Check size={13} on className="kh-pill-check" />
                  <span className="kh-pill-text">任务完成 · 16.7s · 5 轮 · 12,827 ↓142</span>
                </div>
              </Collapse>
            </div>
            {layout !== "compact" && (
              <Field
                className="kh-composer"
                value={s.draft}
                placeholder="描述任务，@ 引用文件，/ 调用命令…"
                focused={!s.sent}
              />
            )}
          </div>
        </Window>
      )}
    </Stage>
  );
}
