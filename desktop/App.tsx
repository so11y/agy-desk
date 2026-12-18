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
import { connect as connectSocket, type WebSocketConnection } from "websocket";

const port = process.env.AGY_DESK_PORT || "3188";
const API_BASE = `http://127.0.0.1:${port}`;
const WS_URL = `ws://127.0.0.1:${port}/ws`;
const desktopHeaders = { "X-Agy-Desktop-Token": process.env.AGY_DESK_ADMIN_TOKEN || "" };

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

interface PermissionItem {
  id: string;
  title: string;
  kind: string;
  rawInput: unknown;
  options: { optionId: string; name: string; kind?: string }[];
}

interface DevtunnelAuth {
  status: "unknown" | "checking" | "logged_out" | "logging_in" | "logged_in" | "error";
  loggedIn: boolean;
  account: string | null;
  provider: string | null;
  verificationUrl?: string | null;
  userCode?: string | null;
  error: string | null;
}

interface Snapshot {
  instanceId: string;
  revision: number;
  agents: AgentItem[];
  tunnelTools: { devtunnel: string | null; cloudflared: string | null; frpc: string | null };
  agy: {
    status: "disconnected" | "connecting" | "connected" | "busy" | "error";
    error: string | null;
    agentInfo: { name: string; version?: string } | null;
    account: { email: string; name: string; initial: string } | null;
    tier: { name?: string; id?: string } | null;
    sessionId: string | null;
    sessionTitle: string;
    cwd: string;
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
    error: string | null;
    devtunnelAuth?: DevtunnelAuth;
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

function App() {
  const snapshot = signal<Snapshot | null>(null);
  const serverOnline = signal(false);
  const notice = signal("");
  const cwdDraft = signal("");
  const cwdEdited = signal(false);
  const customUrlDraft = signal("");
  const connecting = signal(false);
  const qrSrc = signal("");
  let qrKey = "";
  let lastOpenedDeviceCode = "";
  let closed = false;
  let current: Snapshot | null = null;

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
    if (closed || (current && (next.instanceId !== current.instanceId || next.revision <= current.revision))) return;
    current = next;
    snapshot.set(next);
    const key = next.tunnel.pairingUrl;
    if (key !== qrKey) {
      qrKey = key;
      qrSrc.set("");
      api("/api/qr").then(({ dataUrl }) => {
        if (!closed && qrKey === key && dataUrl) qrSrc.set(dataUrl);
      }).catch(() => {
        if (!closed && qrKey === key) {
          qrKey = "";
          flash("二维码加载失败，请重新连接网关");
        }
      });
    }
    if (!cwdEdited() && next.agy.cwd) {
      cwdDraft.set(next.agy.cwd);
    }
  };

  async function api(path: string, body?: Record<string, unknown>) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: body ? "POST" : "GET",
      headers: body ? { ...desktopHeaders, "Content-Type": "application/json" } : desktopHeaders,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      snapshot?: Snapshot;
      dataUrl?: string;
    };
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    if (data.snapshot && !closed) {
      if (path === "/api/state" && data.snapshot.instanceId !== current?.instanceId) current = null;
      applySnapshot(data.snapshot);
    }
    return data;
  }

  effect(() => {
    let socket: WebSocketConnection | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (closed) return;
      let active: WebSocketConnection | null = null;
      try {
        await api("/api/state");
        if (closed) return;
        active = await connectSocket(WS_URL, { headers: desktopHeaders });
        if (closed) return;
        socket = active;
        serverOnline.set(true);
        while (!closed) {
          const packet = await active.read();
          if (packet === null || closed) break;
          if (typeof packet !== "string") continue;
          const msg = JSON.parse(packet) as { snapshot?: Snapshot };
          if (msg.snapshot) applySnapshot(msg.snapshot);
        }
      } catch {
        // A new connection fetches an authoritative state before subscribing.
      } finally {
        socket = null;
        if (active) {
          try { await active.close(); } catch {}
          active.dispose();
        }
        if (!closed) {
          serverOnline.set(false);
          timer = setTimeout(connect, 2000);
        }
      }
    };

    connect();
    cleanup(() => {
      closed = true;
      if (timer) clearTimeout(timer);
      socket?.close().catch(() => {});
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

  effect(() => {
    const auth = tunnelState()?.devtunnelAuth;
    if (auth?.status === "logging_in" && auth.userCode && auth.verificationUrl) {
      if (auth.userCode !== lastOpenedDeviceCode) {
        lastOpenedDeviceCode = auth.userCode;
        void Clipboard.writeText(auth.userCode).catch(() => {});
        void openUrl(auth.verificationUrl).catch(() => {});
        const label = auth.provider === "GitHub" ? "GitHub" : "微软";
        flash(`已打开 ${label} 登录页并复制验证码：${auth.userCode}`);
      }
    } else if (auth?.status !== "logging_in") {
      lastOpenedDeviceCode = "";
    }
  });

  const isAgyConnected = computed(() => {
    const s = agyState()?.status;
    return s === "connected" || s === "busy";
  });

  const isAgyBusy = computed(() => agyState()?.status === "busy");

  const onToggleAgy = async () => {
    if (connecting() || agyState()?.status === "connecting") return;
    connecting.set(true);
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
    } finally {
      connecting.set(false);
    }
  };

  const onApplyCwd = async () => {
    if (connecting() || agyState()?.status === "connecting") return;
    if (!isAgyConnected()) return onToggleAgy();
    connecting.set(true);
    try {
      await api("/api/session/new", { cwd: cwdDraft().trim() || undefined });
      cwdEdited.set(false);
      flash("已切换目录并新建会话");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    } finally {
      connecting.set(false);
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
    try {
      const result = await Clipboard.writeText(url);
      flash(result === "written" ? "已复制配对链接" : result === "requested" ? "已请求复制" : "复制失败");
    } catch { flash("复制失败"); }
  };

  const onOpenBrowser = async () => {
    const url = tunnelState()?.pairingUrl;
    if (!url) return;
    try {
      if (!(await openUrl(url)).opened) flash("无法打开浏览器");
    } catch { flash("无法打开浏览器"); }
  };

  const onRotatePairing = async () => {
    try {
      await api("/api/pairing/rotate", {});
      flash("已刷新二维码并断开旧手机会话");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onStartDevtunnel = async (provider: "github" | "microsoft" = "microsoft") => {
    try {
      const data = await api("/api/tunnel/devtunnel/start", { provider });
      const auth = data.snapshot?.tunnel?.devtunnelAuth;
      if (auth?.status === "logging_in") {
        flash(`正在获取 ${provider === "github" ? "GitHub" : "微软"} 登录验证码，即将自动打开浏览器...`);
      } else {
        flash("正在启动内置隧道 (Dev Tunnel)...");
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onCopyDeviceCode = async () => {
    const code = tunnelState()?.devtunnelAuth?.userCode;
    if (!code) return;
    try {
      await Clipboard.writeText(code);
      flash(`已复制验证码：${code}`);
    } catch {
      flash("复制失败");
    }
  };

  const onOpenDeviceLoginUrl = async () => {
    const url = tunnelState()?.devtunnelAuth?.verificationUrl;
    if (!url) return;
    try {
      if (!(await openUrl(url)).opened) flash("无法打开浏览器");
    } catch {
      flash("无法打开浏览器");
    }
  };

  const onLogoutDevtunnel = async () => {
    try {
      await api("/api/tunnel/devtunnel/logout", {});
      flash("已退出微软隧道登录");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    }
  };

  const onApplyCustomTunnel = async () => {
    try {
      await api("/api/tunnel/custom", {
        url: customUrlDraft().trim(),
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
                  `网关 :${port}`,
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
                    connecting() ||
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
                disabled={!serverOnline() || isAgyBusy() || connecting() || agyState()?.status === "connecting"}
                onPress={onApplyCwd}
                class="rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-2 items-center disabled:opacity-45"
              >
                <Text class="text-xs font-medium text-[#1F2329]">
                  {isAgyConnected() ? "切换目录并新建会话" : "以此目录连接 agy"}
                </Text>
              </Button>
            </View>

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
                        {typeof p.rawInput === "string" ? p.rawInput : JSON.stringify(p.rawInput)}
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
              <View class="flex-row items-center justify-between">
                <Text class="text-xs font-semibold text-[#8C94A3]">
                  内置公网隧道（VS Code 同款）
                </Text>
                {tunnelState()?.devtunnelAuth?.loggedIn ? (
                  <Button
                    disabled={!serverOnline()}
                    onPress={onLogoutDevtunnel}
                    class="rounded-md px-1.5 py-0.5"
                  >
                    <Text class="text-xs text-[#8C94A3]">退出登录</Text>
                  </Button>
                ) : null}
              </View>

              <Text class="text-xs text-[#5C6472]">
                {tunnelState()?.devtunnelAuth?.status === "logging_in"
                  ? `请在打开的 ${tunnelState()?.devtunnelAuth?.provider === "GitHub" ? "GitHub" : "微软"} 页面粘贴下方验证码完成登录，成功后自动开启隧道：`
                  : tunnelState()?.devtunnelAuth?.loggedIn
                    ? `隧道账号已登录${tunnelState()?.devtunnelAuth?.account ? `：${tunnelState()?.devtunnelAuth?.account}` : ""}`
                    : "首次任选 GitHub 或微软登录一次（自动弹页并复制验证码），之后一键直连"}
              </Text>

              {tunnelState()?.devtunnelAuth?.status === "logging_in" ? (
                <View class="rounded-xl bg-[#EFF6FF] border border-[#BFDBFE] p-3 flex-col gap-2">
                  <Text class="text-xs text-[#1D4ED8]">
                    {tunnelState()?.devtunnelAuth?.verificationUrl ?? "正在获取登录地址..."}
                  </Text>
                  <Text class="text-lg font-semibold text-[#1E3A8A]">
                    {tunnelState()?.devtunnelAuth?.userCode
                      ? `验证码：${tunnelState()?.devtunnelAuth?.userCode}`
                      : "正在获取验证码..."}
                  </Text>
                  <View class="flex-row gap-2">
                    <Button
                      disabled={!tunnelState()?.devtunnelAuth?.userCode}
                      onPress={onCopyDeviceCode}
                      class="flex-1 rounded-lg bg-[#2563EB] px-2.5 py-1.5 items-center disabled:opacity-45"
                    >
                      <Text class="text-xs font-medium text-white">复制验证码</Text>
                    </Button>
                    <Button
                      disabled={!tunnelState()?.devtunnelAuth?.verificationUrl}
                      onPress={onOpenDeviceLoginUrl}
                      class="flex-1 rounded-lg bg-white border border-[#93C5FD] px-2.5 py-1.5 items-center disabled:opacity-45"
                    >
                      <Text class="text-xs font-medium text-[#1D4ED8]">打开登录页</Text>
                    </Button>
                  </View>
                </View>
              ) : null}

              {tunnelState()?.devtunnelAuth?.error ? (
                <Text class="text-xs text-[#DC2626]">
                  {tunnelState()?.devtunnelAuth?.error}
                </Text>
              ) : null}

              {tunnelState()?.error ? (
                <Text class="text-xs text-[#DC2626]">
                  {tunnelState()?.error}
                </Text>
              ) : null}

              {!tunnelState()?.devtunnelAuth?.loggedIn &&
              tunnelState()?.devtunnelAuth?.status !== "logging_in" &&
              !(tunnelState()?.mode === "devtunnel" &&
                (tunnelState()?.status === "running" || tunnelState()?.status === "starting")) ? (
                <View class="flex-row gap-2">
                  <Button
                    disabled={!serverOnline() || !snapshot()?.tunnelTools.devtunnel}
                    onPress={() => onStartDevtunnel("github")}
                    class="flex-1 rounded-xl bg-[#1F2329] px-3 py-2 items-center disabled:opacity-45"
                  >
                    <Text class="text-xs font-medium text-white">GitHub 登录开启</Text>
                  </Button>
                  <Button
                    disabled={!serverOnline() || !snapshot()?.tunnelTools.devtunnel}
                    onPress={() => onStartDevtunnel("microsoft")}
                    class="flex-1 rounded-xl bg-[#2563EB] px-3 py-2 items-center disabled:opacity-45"
                  >
                    <Text class="text-xs font-medium text-white">微软登录开启</Text>
                  </Button>
                </View>
              ) : (
                <Button
                  disabled={!serverOnline() || !snapshot()?.tunnelTools.devtunnel}
                  onPress={
                    tunnelState()?.devtunnelAuth?.status === "logging_in" ||
                    (tunnelState()?.mode === "devtunnel" &&
                      (tunnelState()?.status === "running" || tunnelState()?.status === "starting"))
                      ? onStopTunnel
                      : () => onStartDevtunnel("microsoft")
                  }
                  class={
                    tunnelState()?.devtunnelAuth?.status === "logging_in" ||
                    (tunnelState()?.mode === "devtunnel" &&
                      (tunnelState()?.status === "running" || tunnelState()?.status === "starting"))
                      ? "rounded-xl bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 items-center disabled:opacity-45"
                      : "rounded-xl bg-[#2563EB] px-3 py-2 items-center disabled:opacity-45"
                  }
                >
                  <Text
                    class={
                      tunnelState()?.devtunnelAuth?.status === "logging_in" ||
                      (tunnelState()?.mode === "devtunnel" &&
                        (tunnelState()?.status === "running" || tunnelState()?.status === "starting"))
                        ? "text-xs font-medium text-[#DC2626]"
                        : "text-xs font-medium text-white"
                    }
                  >
                    {!snapshot()?.tunnelTools.devtunnel
                      ? "未检测到内置 devtunnel.exe"
                      : tunnelState()?.devtunnelAuth?.status === "logging_in"
                        ? "取消登录"
                        : tunnelState()?.mode === "devtunnel" && tunnelState()?.status === "starting"
                          ? "正在连接公网隧道...（点击取消）"
                          : tunnelState()?.mode === "devtunnel" && tunnelState()?.status === "running"
                            ? "停止公网隧道（切回局域网）"
                            : "一键开启公网隧道"}
                  </Text>
                </Button>
              )}

              <Input
                value={customUrlDraft()}
                onChange={(e) => customUrlDraft.set(e.value)}
                placeholder="或手动填公网 URL（如 frp / 反代地址）"
                class="rounded-xl bg-[#F8F9FB] border border-[#E6E8EE] px-3 py-2 text-xs text-[#1F2329]"
              />
              <View class="flex-row gap-2">
                <Button
                  disabled={!serverOnline()}
                  onPress={onApplyCustomTunnel}
                  class="flex-1 rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-1.5 items-center disabled:opacity-45"
                >
                  <Text class="text-xs text-[#1F2329]">应用手动地址</Text>
                </Button>
                {tunnelState()?.mode === "custom_url" ? (
                  <Button
                    disabled={!serverOnline()}
                    onPress={onStopTunnel}
                    class="rounded-xl bg-[#F4F6F9] border border-[#E6E8EE] px-3 py-1.5 items-center disabled:opacity-45"
                  >
                    <Text class="text-xs text-[#1F2329]">切回局域网</Text>
                  </Button>
                ) : null}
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
