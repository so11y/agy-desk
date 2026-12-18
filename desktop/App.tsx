import {
  Clipboard,
  Image,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  mount,
  openUrl,
  signal,
} from "nsh";
import { Button, Input } from "nsh/base";
import { currentWindow } from "nsh/desktop";

const API_BASE = "http://127.0.0.1:3188";
const WS_URL = "ws://127.0.0.1:3188/ws";

interface AgentItem {
  id: string;
  name: string;
  cli: string;
  protocol: string;
  found: boolean;
  path: string | null;
  enabled: boolean;
  disabledReason: string | null;
}

interface ConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

interface ConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  options: ConfigOptionValue[];
}

interface PermissionItem {
  id: string;
  title: string;
  kind: string;
  rawInput: unknown;
  options: { optionId: string; name: string; kind?: string }[];
}

interface Snapshot {
  agents: AgentItem[];
  tunnelTools: { cloudflared: string | null; frpc: string | null };
  agy: {
    status: "disconnected" | "connecting" | "connected" | "busy" | "error";
    error: string | null;
    agentInfo: { name: string; version?: string } | null;
    account: { email: string; name: string; initial: string } | null;
    tier: { name?: string; id?: string } | null;
    sessionId: string | null;
    sessionTitle: string;
    cwd: string;
    configOptions: ConfigOption[];
    pendingPermissions: PermissionItem[];
  };
  tunnel: {
    port: number;
    mode: string;
    status: string;
    lanUrl: string;
    lanPairingUrl: string;
    publicUrl: string | null;
    pairingUrl: string;
    tokenVersion: number;
    customCommand: string;
    error: string | null;
  };
  clients: {
    total: number;
    remote: number;
  };
}

function statusLabel(status: string): string {
  if (status === "connected") return "已连接";
  if (status === "connecting") return "连接中...";
  if (status === "busy") return "远程执行中";
  if (status === "error") return "连接异常";
  return "未连接";
}

function configTitle(id: string, fallback: string): string {
  if (id === "model") return "默认模型";
  if (id === "thought_level") return "思考强度";
  if (id === "mode") return "执行模式";
  return fallback || id;
}

function App() {
  const snapshot = signal<Snapshot | null>(null);
  const serverOnline = signal(false);
  const notice = signal("");
  const cwdDraft = signal("");
  const cwdEdited = signal(false);
  const customUrlDraft = signal("");
  const customCmdDraft = signal("");

  effect(() => {
    try {
      const win = currentWindow();
      win.set({ title: "Agy Desk · 远程连接器" });
      win.setBounds({ size: { width: 820, height: 660 } });
    } catch {
      // Ignore in headless test runner
    }
  });

  const flash = (msg: string) => {
    notice.set(msg);
    setTimeout(() => {
      if (notice() === msg) notice.set("");
    }, 3500);
  };

  const applySnapshot = (next: Snapshot) => {
    snapshot.set(next);
    if (!cwdEdited() && next.agy.cwd) {
      cwdDraft.set(next.agy.cwd);
    }
  };

  async function api(path: string, body?: Record<string, unknown>) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      snapshot?: Snapshot;
    };
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    if (data.snapshot) {
      applySnapshot(data.snapshot);
    }
    return data;
  }

  effect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed) return;
      try {
        await api("/api/state");
        serverOnline.set(true);
      } catch {
        serverOnline.set(false);
        timer = setTimeout(connect, 2000);
        return;
      }

      try {
        ws = new WebSocket(WS_URL);
        ws.onopen = () => serverOnline.set(true);
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as { snapshot?: Snapshot };
            if (msg.snapshot) applySnapshot(msg.snapshot);
          } catch {
            // ignore
          }
        };
        ws.onclose = () => {
          if (closed) return;
          serverOnline.set(false);
          timer = setTimeout(connect, 2000);
        };
        ws.onerror = () => ws?.close();
      } catch {
        serverOnline.set(false);
        timer = setTimeout(connect, 2000);
      }
    };

    connect();
    cleanup(() => {
      closed = true;
      if (timer) clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    });
  });

  const agyAgent = computed(
    () => snapshot()?.agents.find((a) => a.id === "agy") ?? null,
  );
  const codexAgent = computed(
    () => snapshot()?.agents.find((a) => a.id === "codex") ?? null,
  );
  const agyState = computed(() => snapshot()?.agy ?? null);
  const tunnelState = computed(() => snapshot()?.tunnel ?? null);
  const configOptions = computed(() => agyState()?.configOptions ?? []);

  const isAgyConnected = computed(() => {
    const s = agyState()?.status;
    return s === "connected" || s === "busy";
  });

  const isAgyBusy = computed(() => agyState()?.status === "busy");

  const qrSrc = computed(() => {
    const t = tunnelState();
    if (!t) return "";
    return `${API_BASE}/api/qr.png?v=${t.tokenVersion}&u=${encodeURIComponent(t.pairingUrl)}`;
  });

  const onToggleAgy = async () => {
    try {
      if (isAgyConnected()) {
        await api("/api/agents/agy/disconnect", {});
        flash("已断开 Antigravity");
      } else {
        await api("/api/agents/agy/connect", {
          cwd: cwdDraft().trim() || undefined,
        });
        cwdEdited.set(false);
        flash("Antigravity (agy) 已启动，手机可直接扫码对话");
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onApplyCwd = async () => {
    try {
      if (isAgyConnected()) {
        await api("/api/session/new", { cwd: cwdDraft().trim() || undefined });
        cwdEdited.set(false);
        flash("已切换目录并新建会话");
      } else {
        await onToggleAgy();
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onSetConfig = async (configId: string, value: string) => {
    try {
      await api("/api/session/config", { configId, value });
      flash("已同步配置到远程会话");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onResolvePerm = async (permId: string, optionId: string) => {
    try {
      await api(`/api/permissions/${encodeURIComponent(permId)}`, { optionId });
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onCopyUrl = async () => {
    const url = tunnelState()?.pairingUrl;
    if (!url) return;
    await Clipboard.writeText(url);
    flash("已复制配对链接");
  };

  const onOpenBrowser = async () => {
    const url = tunnelState()?.pairingUrl;
    if (!url) return;
    await openUrl(url);
  };

  const onRotatePairing = async () => {
    try {
      await api("/api/pairing/rotate", {});
      flash("已刷新二维码并断开旧手机会话");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onStartCloudflared = async () => {
    try {
      await api("/api/tunnel/cloudflared", {});
      flash("正在启动 cloudflared 隧道...");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onApplyCustomTunnel = async () => {
    try {
      await api("/api/tunnel/custom", {
        url: customUrlDraft().trim(),
        command: customCmdDraft().trim(),
      });
      flash("已更新远程隧道地址与二维码");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onStopTunnel = async () => {
    try {
      await api("/api/tunnel/stop", {});
      customUrlDraft.set("");
      customCmdDraft.set("");
      flash("已切回局域网模式");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View class="flex-1 flex-col bg-[#F6F7F9]">
      {/* Compact Header Bar */}
      <View class="flex-row items-center justify-between px-5 py-3.5 bg-white border-b border-[#E6E8EE]">
        <View class="flex-row items-center gap-2.5">
          <View
            class={
              serverOnline()
                ? "w-2.5 h-2.5 rounded-full bg-[#10B981]"
                : "w-2.5 h-2.5 rounded-full bg-[#DC2626]"
            }
          />
          <Text class="text-base font-semibold text-[#1F2329]">Agy Desk</Text>
          <Text class="text-xs text-[#8C94A3]">
            {serverOnline()
              ? [
                  "网关 :3188",
                  agyState()?.account?.email,
                  agyState()?.tier?.name,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : "等待本地网关启动..."}
          </Text>
        </View>
        <View class="flex-row items-center gap-3">
          {notice() ? (
            <Text class="text-xs text-[#2563EB]">{notice()}</Text>
          ) : null}
          <View class="rounded-full bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-1">
            <Text class="text-xs text-[#5C6472]">
              已连手机：{snapshot()?.clients.remote ?? 0}
            </Text>
          </View>
        </View>
      </View>

      {agyState()?.error ? (
        <View class="px-5 py-2 bg-[#FEF2F2] border-b border-[#FECACA]">
          <Text class="text-xs text-[#DC2626]">{agyState()?.error}</Text>
        </View>
      ) : null}

      {/* Main Two-Column Control Console */}
      <Scroll class="flex-1 p-5">
        <View class="flex-row gap-5 items-start">
          {/* Left Column: Agents + Workspace + Model Defaults */}
          <View class="flex-1 flex-col gap-4">
            {/* Agents Card */}
            <View class="rounded-2xl bg-white border border-[#E6E8EE] p-4 flex-col gap-3">
              <Text class="text-xs font-semibold text-[#8C94A3]">
                1. 启动本机智能体
              </Text>

              {/* Antigravity */}
              <View
                class={
                  isAgyConnected()
                    ? "rounded-xl bg-[#F8FAFF] border border-[#93C5FD] p-3.5 flex-col gap-2.5"
                    : "rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] p-3.5 flex-col gap-2.5"
                }
              >
                <View class="flex-row items-center justify-between">
                  <Text class="text-sm font-semibold text-[#1F2329]">
                    Antigravity (agy)
                  </Text>
                  <Text
                    class={
                      isAgyConnected()
                        ? "text-xs font-medium text-[#059669]"
                        : "text-xs text-[#8C94A3]"
                    }
                  >
                    {statusLabel(agyState()?.status ?? "disconnected")}
                  </Text>
                </View>
                <Text class="text-xs text-[#8C94A3]">
                  {agyAgent()?.path
                    ? `${agyAgent()?.path}（独立会话库：agy-desk）`
                    : "未在 PATH 中检测到 agy.exe"}
                </Text>
                <Button
                  disabled={
                    !serverOnline() ||
                    !agyAgent()?.found ||
                    agyState()?.status === "connecting"
                  }
                  onPress={onToggleAgy}
                  class={
                    isAgyConnected()
                      ? "rounded-xl bg-[#FEF2F2] border border-[#FECACA] px-4 py-2 items-center"
                      : "rounded-xl bg-[#1F2329] px-4 py-2 items-center disabled:opacity-45"
                  }
                >
                  <Text
                    class={
                      isAgyConnected()
                        ? "text-sm font-medium text-[#DC2626]"
                        : "text-sm font-medium text-white"
                    }
                  >
                    {isAgyConnected()
                      ? "断开 Antigravity"
                      : agyState()?.status === "connecting"
                        ? "正在启动 agy acp..."
                        : "连接 Antigravity"}
                  </Text>
                </Button>
              </View>

              {/* Codex (Disabled) */}
              <View class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] p-3.5 flex-col gap-2 opacity-60">
                <View class="flex-row items-center justify-between">
                  <Text class="text-sm font-semibold text-[#1F2329]">
                    Codex (codex)
                  </Text>
                  <Text class="text-xs text-[#8C94A3]">暂未启用</Text>
                </View>
                <Text class="text-xs text-[#8C94A3]">
                  {codexAgent()?.path ?? "未检测到 codex.exe"}
                </Text>
                <Button
                  disabled={true}
                  class="rounded-xl bg-[#EEF0F4] border border-[#E6E8EE] px-4 py-2 items-center"
                >
                  <Text class="text-xs text-[#8C94A3]">
                    连接 Codex（暂未启用）
                  </Text>
                </Button>
              </View>
            </View>

            {/* Working Directory */}
            <View class="rounded-2xl bg-white border border-[#E6E8EE] p-4 flex-col gap-2.5">
              <Text class="text-xs font-semibold text-[#8C94A3]">
                2. 工作目录
              </Text>
              <Input
                value={cwdDraft()}
                onChange={(e) => {
                  cwdEdited.set(true);
                  cwdDraft.set(e.value);
                }}
                placeholder="输入项目或工作目录路径"
                class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs text-[#1F2329]"
              />
              <Button
                disabled={!serverOnline() || isAgyBusy()}
                onPress={onApplyCwd}
                class="rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 items-center disabled:opacity-45"
              >
                <Text class="text-xs font-medium text-[#1F2329]">
                  {isAgyConnected() ? "切换目录并新建会话" : "以此目录连接 agy"}
                </Text>
              </Button>
            </View>

            {/* Quick Model / Thinking / Mode Settings (Synced with Phone) */}
            {isAgyConnected() && configOptions().length > 0 ? (
              <View class="rounded-2xl bg-white border border-[#E6E8EE] p-4 flex-col gap-3">
                <Text class="text-xs font-semibold text-[#8C94A3]">
                  3. 当前模型与模式（与手机端实时同步）
                </Text>
                {configOptions().map((cfg) => (
                  <View class="flex-col gap-1.5">
                    <Text class="text-xs text-[#5C6472]">
                      {configTitle(cfg.id, cfg.name)}
                    </Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      {cfg.options.map((opt) => (
                        <Button
                          onPress={() => onSetConfig(cfg.id, opt.value)}
                          class={
                            opt.value === cfg.currentValue
                              ? "rounded-full bg-[#EFF6FF] border border-[#93C5FD] px-2.5 py-1"
                              : "rounded-full bg-[#F8F9FB] border border-[#E6E8EE] px-2.5 py-1"
                          }
                        >
                          <Text
                            class={
                              opt.value === cfg.currentValue
                                ? "text-xs font-semibold text-[#2563EB]"
                                : "text-xs text-[#5C6472]"
                            }
                          >
                            {opt.name || opt.value}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Pending Tool Approval Alert (only visible when needed) */}
            {(agyState()?.pendingPermissions ?? []).length > 0 ? (
              <View class="flex-col gap-2">
                {(agyState()?.pendingPermissions ?? []).map((p) => (
                  <View class="rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] p-4 flex-col gap-2">
                    <Text class="text-sm font-semibold text-[#B45309]">
                      待审批操作：{p.title}
                    </Text>
                    {p.rawInput ? (
                      <Text class="text-xs text-[#78350F]">
                        {JSON.stringify(p.rawInput)}
                      </Text>
                    ) : null}
                    <View class="flex-row flex-wrap gap-2">
                      {p.options.map((opt) => (
                        <Button
                          onPress={() => onResolvePerm(p.id, opt.optionId)}
                          class="rounded-lg bg-[#1F2329] px-3 py-1.5"
                        >
                          <Text class="text-xs text-white">
                            {opt.name || opt.optionId}
                          </Text>
                        </Button>
                      ))}
                    </View>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          {/* Right Column: QR Code + Tunnel Center */}
          <View class="w-[340px] rounded-2xl bg-white border border-[#E6E8EE] p-4 flex-col gap-3.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs font-semibold text-[#8C94A3]">
                手机扫码连接（网页版对话）
              </Text>
              <Text class="text-xs text-[#2563EB]">
                {tunnelState()?.publicUrl ? "公网隧道" : "局域网"}
              </Text>
            </View>

            {qrSrc() ? (
              <View class="items-center justify-center bg-white border border-[#E6E8EE] rounded-xl p-2.5 self-center">
                <Image src={qrSrc()} class="w-[184px] h-[184px]" />
              </View>
            ) : (
              <View class="w-[184px] h-[184px] bg-[#F4F6F9] rounded-xl items-center justify-center self-center">
                <Text class="text-xs text-[#8C94A3]">等待网关就绪</Text>
              </View>
            )}

            <View class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2">
              <Text class="text-xs text-[#5C6472]">
                {tunnelState()?.pairingUrl ?? "等待生成链接..."}
              </Text>
            </View>

            <View class="flex-row gap-2">
              <Button
                disabled={!tunnelState()}
                onPress={onCopyUrl}
                class="flex-1 rounded-xl bg-[#1F2329] px-3 py-2 items-center disabled:opacity-45"
              >
                <Text class="text-xs font-medium text-white">复制配对链接</Text>
              </Button>
              <Button
                disabled={!tunnelState()}
                onPress={onOpenBrowser}
                class="flex-1 rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 items-center disabled:opacity-45"
              >
                <Text class="text-xs font-medium text-[#1F2329]">
                  浏览器打开
                </Text>
              </Button>
            </View>

            {/* Tunnel Controls */}
            <View class="pt-3 border-t border-[#E6E8EE] flex-col gap-2.5">
              <Text class="text-xs font-semibold text-[#8C94A3]">
                远程隧道设置（VS Code 转发 / frp / Cloudflared）
              </Text>

              {tunnelState()?.error ? (
                <Text class="text-xs text-[#DC2626]">
                  {tunnelState()?.error}
                </Text>
              ) : null}

              <Input
                value={customUrlDraft()}
                onChange={(e) => customUrlDraft.set(e.value)}
                placeholder="公网 URL（如 https://xxx-3188.asse.devtunnels.ms）"
                class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs text-[#1F2329]"
              />
              <Input
                value={customCmdDraft()}
                onChange={(e) => customCmdDraft.set(e.value)}
                placeholder="可选隧道命令（如 frpc -c frpc.toml）"
                class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs text-[#1F2329]"
              />

              <View class="flex-row gap-2">
                <Button
                  disabled={!serverOnline()}
                  onPress={onApplyCustomTunnel}
                  class="flex-1 rounded-xl bg-[#2563EB] px-3 py-2 items-center disabled:opacity-45"
                >
                  <Text class="text-xs font-medium text-white">应用隧道</Text>
                </Button>
                <Button
                  disabled={!serverOnline()}
                  onPress={onStopTunnel}
                  class="flex-1 rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 items-center disabled:opacity-45"
                >
                  <Text class="text-xs text-[#1F2329]">切回局域网</Text>
                </Button>
              </View>

              <View class="flex-row gap-2">
                <Button
                  disabled={!serverOnline()}
                  onPress={onStartCloudflared}
                  class="flex-1 rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-1.5 items-center disabled:opacity-45"
                >
                  <Text class="text-xs text-[#5C6472]">一键 Cloudflared</Text>
                </Button>
                <Button
                  disabled={!serverOnline()}
                  onPress={onRotatePairing}
                  class="flex-1 rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-1.5 items-center disabled:opacity-45"
                >
                  <Text class="text-xs text-[#5C6472]">刷新码 / 踢手机</Text>
                </Button>
              </View>
            </View>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

mount(App);
