import { createSignal, createMemo, createEffect, onMount, onCleanup, Show, For, lazy, Suspense } from "solid-js";
import { isServer } from "solid-js/web";
import { signIn, signOut } from "@auth/solid-start/client";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { applyTheme, readStoredTheme, type ThemeMode } from "~/lib/theme";
import { workflowNavActions } from "~/lib/workflowHeaderActions";
import type { UserProfileData } from "~/components/UserProfileModal";

const UserProfileModal = lazy(() => import("~/components/UserProfileModal"));

const fetchSession = async () => {
  try {
    const res = await fetch("/api/auth/session");
    if (!res.ok) return null;
    const session = await res.json();
    return session && typeof session === "object" && Object.keys(session).length > 0 ? session : null;
  } catch (e) {
    return null;
  }
};

const configLinks = [
  { path: "/TrustedCA", label: "Trusted CAs" },
  { path: "/connections", label: "Connections" },
  { path: "/protos", label: "Protos" },
  { path: "/database", label: "Database" },
];

const publicNavLinks = ["/library", "/about"];

const linkLabel = (path: string) => {
  switch (path) {
    case "/library":
      return "Library";
    case "/dashboards":
      return "Dashboards";
    case "/workflows":
      return "Workflows";
    case "/requests":
      return "Requests";
    case "/about":
      return "About";
    default:
      return path.replace("/", "").charAt(0).toUpperCase() + path.replace("/", "").slice(1);
  }
};

export default function Nav() {
  // Do not serialize an anonymous SSR result: it briefly replaces an active
  // browser session after every native navigation. Keep this state client-only.
  const [session, setSession] = createSignal<any | null | undefined>(undefined);
  const [mobileOpen, setMobileOpen] = createSignal(false);
  const [theme, setTheme] = createSignal<ThemeMode>("dark");
  const [dbStatus, setDbStatus] = createSignal<"checking" | "connected" | "disconnected">("checking");
  const [dbError, setDbError] = createSignal<string | null>(null);
  const [currentPath, setCurrentPath] = createSignal("");
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [namespace, setNamespace] = createSignal("");
  const [profileData, setProfileData] = createSignal<UserProfileData | null>(null);
  const [configOpen, setConfigOpen] = createSignal(false);
  const [mobileConfigOpen, setMobileConfigOpen] = createSignal(false);
  const [pendingApprovalsCount, setPendingApprovalsCount] = createSignal(0);
  let configDropdownRef: HTMLLIElement | undefined;

  const isConfigActive = createMemo(() => configLinks.some((l) => currentPath() === l.path));

  const canEditDashboards = createMemo(() => {
    const p = profileData();
    if (!p) return true;
    return p.capabilities ? p.capabilities.canEditDashboards : p.platformRole !== "viewer";
  });

  const canManageWorkflows = createMemo(() => {
    const p = profileData();
    if (!p) return false;
    return Boolean(p.capabilities?.canManageWorkflows);
  });

  const canUseRequests = createMemo(() => {
    const p = profileData();
    if (!p) return false;
    return Boolean(p.capabilities?.canUseRequests);
  });

  const isPrivileged = createMemo(() => {
    const p = profileData();
    if (!p) return false;
    return Boolean(
      p.capabilities?.canManageWorkflows ||
        p.capabilities?.canManageDatabase ||
        p.capabilities?.canManageConnections ||
        p.platformRole === "admin" ||
        p.platformRole === "creator"
    );
  });

  const visibleConfigLinks = createMemo(() => {
    const p = profileData();
    if (!p || !p.capabilities) return [];
    const c = p.capabilities;
    return configLinks.filter((item) => {
      if (item.path === "/database") return c.canManageDatabase;
      if (item.path === "/connections") return c.canManageConnections;
      if (item.path === "/TrustedCA") return c.canManageCAs;
      if (item.path === "/protos") return c.canManageProtos;
      return false;
    });
  });

  createEffect(() => {
    if (isConfigActive()) setMobileConfigOpen(true);
  });

  const refreshProfile = async () => {
    if (isServer || !session()) return;
    try {
      const r = await fetch("/api/user/profile");
      const json = await r.json();
      if (json.success && json.data) {
        setProfileData(json.data);
        setNamespace(json.data.namespace || "");
      }
    } catch {}
  };

  const quickResetGroups = async (e: Event) => {
    e.stopPropagation();
    try {
      const r = await fetch("/api/user/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resetSimulation: true }),
      });
      const json = await r.json();
      if (json.success && json.data) {
        setProfileData(json.data);
        setNamespace(json.data.namespace || "");
        window.dispatchEvent(new CustomEvent("user-groups-changed", { detail: json.data }));
        window.dispatchEvent(new CustomEvent("user-namespace-changed", { detail: json.data }));
      }
    } catch {}
  };

  let disposed = false;
  let healthInterval: ReturnType<typeof setInterval> | undefined;
  let approvalsInterval: ReturnType<typeof setInterval> | undefined;

  const refreshApprovalCount = async () => {
    if (isServer || disposed || !session()) {
      setPendingApprovalsCount(0);
      return;
    }
    try {
      const res = await fetch("/api/approvals?countOnly=1", { credentials: "include" });
      if (!res.ok || disposed) return;
      const json = await res.json();
      if (!disposed && json?.success && typeof json.data?.pendingCount === "number") {
        setPendingApprovalsCount(json.data.pendingCount);
      }
    } catch {}
  };

  const checkDbHealth = async () => {
    if (isServer || disposed || document.hidden || !isPrivileged()) return;
    try {
      const res = await fetch("/api/health");
      const json = await res.json().catch(() => ({}));
      if (disposed) return;
      if (res.ok && json.status === "ok") {
        setDbStatus("connected");
        setDbError(null);
      } else {
        setDbStatus("disconnected");
        setDbError(json.error || json.message || "Database unreachable");
      }
    } catch (err: any) {
      if (disposed) return;
      setDbStatus("disconnected");
      setDbError(err?.message || "Health check failed");
    }
  };

  onMount(async () => {
    setCurrentPath(window.location.pathname);
    const savedTheme = readStoredTheme();
    setTheme(savedTheme);
    applyTheme(savedTheme, false);
    const onPopState = () => setCurrentPath(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    onCleanup(() => {
      disposed = true;
      if (healthInterval) clearInterval(healthInterval);
      if (approvalsInterval) clearInterval(approvalsInterval);
      window.removeEventListener("popstate", onPopState);
    });

    const onDocClick = (e: MouseEvent) => {
      if (configDropdownRef && !configDropdownRef.contains(e.target as Node)) {
        setConfigOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConfigOpen(false);
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    });

    const openSettings = () => { if (session()) setSettingsOpen(true); };
    const onGroupsChanged = () => {
      refreshProfile();
      void refreshApprovalCount();
    };
    const onApprovalsUpdated = () => {
      void refreshApprovalCount();
    };
    const onWindowFocus = () => {
      if (session()) void refreshApprovalCount();
    };
    const onVisibilityChange = () => {
      if (!document.hidden && isPrivileged()) checkDbHealth();
      if (!document.hidden && session()) void refreshApprovalCount();
    };
    window.addEventListener("open-user-settings", openSettings);
    window.addEventListener("user-groups-changed", onGroupsChanged);
    window.addEventListener("approvals-updated", onApprovalsUpdated);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    onCleanup(() => {
      window.removeEventListener("open-user-settings", openSettings);
      window.removeEventListener("user-groups-changed", onGroupsChanged);
      window.removeEventListener("approvals-updated", onApprovalsUpdated);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    });

    setSession(await fetchSession());
    if (disposed) return;
    if (session()) {
      await refreshProfile();
      await refreshApprovalCount();
      if (!disposed) {
        approvalsInterval = setInterval(() => {
          if (!document.hidden) void refreshApprovalCount();
        }, 30000);
      }
    }
    if (!disposed && isPrivileged()) {
      checkDbHealth();
      healthInterval = setInterval(checkDbHealth, 30000);
    }
  });

  const toggleTheme = () => {
    const nextTheme = theme() === "dark" ? "light" : "dark";
    setTheme(nextTheme);
    applyTheme(nextTheme);
  };

  // Use a simpler active check that doesn't rely on useLocation to avoid router context issues
  const active = (path: string) => {
    return currentPath() === path
      ? "text-white bg-zinc-800/80 font-semibold shadow-sm"
      : "text-zinc-400 hover:text-white hover:bg-zinc-800/50";
  };

  const activeMobile = (path: string) => {
    return currentPath() === path
      ? "text-purple-400 font-semibold"
      : "text-zinc-500 hover:text-zinc-300";
  };

  return (
    <>
    <nav class="sticky top-0 z-50 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur-xl">
      <div class="mx-auto flex max-w-7xl 2xl:max-w-[90rem] items-center justify-between px-4 sm:px-6 py-3.5">
        {/* Logo / Home */}
        <a href="/" class="flex items-center gap-3 group shrink-0" aria-label="Home">
          <div class="relative flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500/20 to-violet-600/30 border border-blue-500/30 p-0.5 shadow-lg shadow-blue-500/20 transition-transform group-hover:scale-105 overflow-hidden">
            <img src="/favicon.svg" alt="Home" class="h-full w-full object-contain" />
          </div>
          <span class="text-lg font-bold tracking-tight text-white">
            Ho<span class="gradient-text">me</span>
          </span>
        </a>

        {/* Desktop Navigation Links */}
        <ul class="hidden lg:flex items-center gap-1">
          <Show
            when={session()}
            fallback={
              <For each={publicNavLinks}>
                {(path) => (
                  <li>
                    <a
                      href={path}
                      rel="external"
                      class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active(path)}`}
                    >
                      {linkLabel(path)}
                    </a>
                  </li>
                )}
              </For>
            }
          >
            <li>
              <a
                href="/library"
                rel="external"
                class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/library")}`}
              >
                Library
              </a>
            </li>
            <Show when={canEditDashboards()}>
              <li>
                <a
                  href="/dashboards"
                  rel="external"
                  class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/dashboards")}`}
                >
                  Dashboards
                </a>
              </li>
            </Show>
            <Show when={canManageWorkflows()}>
              <li>
                <a
                  href="/workflows"
                  rel="external"
                  class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/workflows")}`}
                >
                  Workflows
                </a>
              </li>
            </Show>
            <Show when={canUseRequests()}>
              <li>
                <a
                  href="/requests"
                  rel="external"
                  class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/requests")}`}
                >
                  Requests
                </a>
              </li>
            </Show>
            <li>
              <a
                href="/approvals"
                rel="external"
                class={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/approvals")}`}
              >
                <span>Approvals</span>
                <Show when={pendingApprovalsCount() > 0}>
                  <span class="rounded-full bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.2 text-[10px] font-bold text-amber-300">
                    {pendingApprovalsCount()}
                  </span>
                </Show>
              </a>
            </li>
            {/* Config dropdown (Creator & Admin) */}
            <Show when={visibleConfigLinks().length > 0}>
              <li class="relative" ref={configDropdownRef}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfigOpen(!configOpen());
                  }}
                  class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 inline-flex items-center gap-1.5 ${
                    isConfigActive() || configOpen()
                      ? "text-white bg-zinc-800/80 font-semibold shadow-sm"
                      : "text-zinc-400 hover:text-white hover:bg-zinc-800/50"
                  }`}
                  aria-expanded={configOpen()}
                  aria-haspopup="true"
                >
                  <span>Config</span>
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    class={`transition-transform duration-200 ${configOpen() ? "rotate-180" : ""}`}
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                <Show when={configOpen()}>
                  <div class="absolute left-0 top-full mt-1.5 w-44 rounded-xl border border-zinc-800/90 bg-zinc-950/95 p-1.5 shadow-2xl backdrop-blur-xl z-50">
                    <For each={visibleConfigLinks()}>
                      {(item) => (
                        <a
                          href={item.path}
                          rel="external"
                          onClick={() => setConfigOpen(false)}
                          class={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-150 ${active(item.path)}`}
                        >
                          {item.label}
                        </a>
                      )}
                    </For>
                  </div>
                </Show>
              </li>
            </Show>
            <li>
              <a
                href="/about"
                rel="external"
                class={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors duration-200 ${active("/about")}`}
              >
                About
              </a>
            </li>
            <Show when={workflowNavActions()}>
              {(actions) => (
                <li class="ml-2 pl-2 border-l border-zinc-800/80 flex items-center">
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() => actions().onRun()}
                    disabled={actions().isRunning() || actions().isSaving()}
                    title={`Run "${actions().workflowName() || "workflow"}" without saving`}
                  >
                    <Show
                      when={actions().isRunning()}
                      fallback={
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <polygon points="5 3 19 12 5 21 5 3" />
                        </svg>
                      }
                    >
                      <svg class="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
                        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                    </Show>
                    <span>{actions().isRunning() ? "Running..." : "Run"}</span>
                  </Button>
                </li>
              )}
            </Show>
          </Show>
        </ul>

        {/* Right Corner (Status + Auth) */}
        <div class="flex items-center gap-3">
          <Show when={workflowNavActions()}>
            {(actions) => (
              <Button
                type="button"
                variant="primary"
                size="sm"
                class="lg:hidden"
                onClick={() => actions().onRun()}
                disabled={actions().isRunning() || actions().isSaving()}
                title={`Run "${actions().workflowName() || "workflow"}" without saving`}
              >
                <Show
                  when={actions().isRunning()}
                  fallback={
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <polygon points="5 3 19 12 5 21 5 3" />
                    </svg>
                  }
                >
                  <svg class="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
                    <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                </Show>
                <span>{actions().isRunning() ? "Running" : "Run"}</span>
              </Button>
            )}
          </Show>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme() === "dark" ? "light" : "dark"} theme`}
            aria-pressed={theme() === "light"}
            title={`Switch to ${theme() === "dark" ? "light" : "dark"} theme`}
            class="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-700/70 bg-zinc-900/70 px-2.5 text-zinc-200 shadow-sm backdrop-blur-md transition-colors hover:bg-zinc-800/80 hover:text-white sm:px-3"
          >
            <Show when={theme() === "dark"} fallback={
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"></path></svg>
            }>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"></path></svg>
            </Show>
            <span class="hidden sm:inline text-xs font-medium">{theme() === "dark" ? "Light" : "Dark"}</span>
          </button>
          <Show when={isPrivileged()}>
          <Show
            when={dbStatus() === "connected"}
            fallback={
              <Show
                when={dbStatus() === "disconnected"}
                fallback={
                  <Badge variant="secondary" class="gap-1.5 px-3 py-1 hidden sm:inline-flex text-zinc-400">
                    <span class="h-2 w-2 rounded-full bg-zinc-500 animate-pulse"></span>
                    <span>Checking DB</span>
                  </Badge>
                }
              >
                <Badge
                  variant="secondary"
                  class="gap-1.5 px-3 py-1 hidden sm:inline-flex cursor-pointer bg-rose-500/10 text-rose-400 border border-rose-500/30"
                  title={dbError() || "SurrealDB is unreachable. Check SURREALDB_URL in .env"}
                  onClick={() => checkDbHealth()}
                >
                  <span class="relative flex h-2 w-2">
                    <span class="h-2 w-2 rounded-full bg-rose-500"></span>
                  </span>
                  <span>DB Disconnected</span>
                </Badge>
              </Show>
            }
          >
            <Badge variant="success" class="gap-1.5 px-3 py-1 hidden sm:inline-flex">
              <span class="relative flex h-2 w-2">
                <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
                <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
              </span>
              <span>Live</span>
            </Badge>
          </Show>
          </Show>

          <div class="hidden sm:block">
            <Show
              when={session() !== undefined}
              fallback={<div class="h-8 w-20" aria-label="Checking session" />}
            >
              <Show
                when={session()}
                fallback={
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => signIn("oidc", { callbackUrl: typeof window !== "undefined" ? window.location.href : "/" })}
                  >
                    Log In
                  </Button>
                }
              >
                <div class="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setSettingsOpen(true)}
                    aria-label="Open user profile and groups"
                    title="User Profile · Groups · Permissions · Namespace"
                    class={`flex items-center gap-2 max-w-64 ${
                      profileData()?.isSimulating
                        ? "border-amber-500/60 bg-amber-500/15 text-amber-100 hover:bg-amber-500/25"
                        : "hover:border-purple-500/50"
                    }`}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="shrink-0 text-purple-400">
                      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                      <circle cx="12" cy="7" r="4"></circle>
                    </svg>
                    <span class="truncate">
                      {namespace() ? `@${namespace()}` : session()?.user?.name || session()?.user?.sub || "Profile"}
                    </span>
                    <Show when={profileData()?.platformRole}>
                      <span
                        class={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                          profileData()?.platformRole === "admin"
                            ? "bg-emerald-500/25 text-emerald-300"
                            : profileData()?.platformRole === "creator"
                              ? "bg-blue-500/25 text-blue-300"
                              : profileData()?.platformRole === "user"
                                ? "bg-cyan-500/25 text-cyan-300"
                                : "bg-zinc-700/60 text-zinc-300"
                        }`}
                      >
                        {profileData()?.platformRole}
                      </span>
                    </Show>
                    <Show when={(profileData()?.allGrants?.length || 0) > 0 || profileData()?.isSimulating}>
                      <span
                        class={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                          profileData()?.isSimulating
                            ? "bg-amber-500/30 text-amber-200"
                            : "bg-purple-500/20 text-purple-300"
                        }`}
                      >
                        {profileData()?.activeGrants?.length || 0}/{profileData()?.allGrants?.length || 0}
                      </span>
                    </Show>
                  </Button>
                  <Show when={profileData()?.isSimulating}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={quickResetGroups}
                      title="Reset — Enable back your full FerrisKey role, spaces, and personal ownership"
                      class="border-amber-500/50 bg-amber-500/20 text-amber-200 hover:bg-amber-500/35 text-xs px-2.5 gap-1"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                        <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                        <path d="M3 3v5h5" />
                      </svg>
                      <span>Reset</span>
                    </Button>
                  </Show>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => signOut()}
                  >
                    Logout
                  </Button>
                </div>
              </Show>
            </Show>
          </div>

          {/* Mobile hamburger */}
          <button
            class="lg:hidden inline-flex items-center justify-center h-9 w-9 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800/60 transition-colors"
            onClick={() => setMobileOpen(!mobileOpen())}
            aria-label="Toggle menu"
          >
            <Show when={!mobileOpen()} fallback={
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            }>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
            </Show>
          </button>
        </div>
      </div>

      {/* Mobile slide-out menu */}
      <Show when={mobileOpen()}>
        <div class="lg:hidden border-t border-zinc-800/80 bg-zinc-950/95 backdrop-blur-xl">
          <div class="px-4 py-4 space-y-1">
            <Show
              when={session()}
              fallback={
                <For each={publicNavLinks}>
                  {(path) => (
                    <a
                      href={path}
                      rel="external"
                      onClick={() => setMobileOpen(false)}
                      class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active(path)}`}
                    >
                      {linkLabel(path)}
                    </a>
                  )}
                </For>
              }
            >
              <a
                href="/library"
                rel="external"
                onClick={() => setMobileOpen(false)}
                class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/library")}`}
              >
                Library
              </a>
              <Show when={canEditDashboards()}>
                <a
                  href="/dashboards"
                  rel="external"
                  onClick={() => setMobileOpen(false)}
                  class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/dashboards")}`}
                >
                  Dashboards
                </a>
              </Show>
              <Show when={canManageWorkflows()}>
                <a
                  href="/workflows"
                  rel="external"
                  onClick={() => setMobileOpen(false)}
                  class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/workflows")}`}
                >
                  Workflows
                </a>
              </Show>
              <Show when={canUseRequests()}>
                <a
                  href="/requests"
                  rel="external"
                  onClick={() => setMobileOpen(false)}
                  class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/requests")}`}
                >
                  Requests
                </a>
              </Show>
              <a
                href="/approvals"
                rel="external"
                onClick={() => setMobileOpen(false)}
                class={`flex items-center justify-between rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/approvals")}`}
              >
                <span>Approvals</span>
                <Show when={pendingApprovalsCount() > 0}>
                  <span class="rounded-full bg-amber-500/20 border border-amber-500/40 px-2 py-0.5 text-[10px] font-bold text-amber-300">
                    {pendingApprovalsCount()}
                  </span>
                </Show>
              </a>
              {/* Mobile Config Accordion */}
              <Show when={visibleConfigLinks().length > 0}>
                <div class="rounded-xl border border-zinc-800/60 bg-zinc-900/30 p-2 my-1">
                  <button
                    type="button"
                    onClick={() => setMobileConfigOpen(!mobileConfigOpen())}
                    class="flex w-full items-center justify-between px-2 py-1.5 text-sm font-medium text-zinc-300 hover:text-white"
                  >
                    <span class={isConfigActive() ? "text-purple-400 font-semibold" : ""}>Config</span>
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      class={`transition-transform duration-200 ${mobileConfigOpen() ? "rotate-180" : ""}`}
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>
                  <Show when={mobileConfigOpen()}>
                    <div class="mt-1 space-y-1 pl-2 border-l border-zinc-800 ml-2">
                      <For each={visibleConfigLinks()}>
                        {(item) => (
                          <a
                            href={item.path}
                            rel="external"
                            onClick={() => {
                              setMobileOpen(false);
                              setMobileConfigOpen(false);
                            }}
                            class={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-200 ${active(item.path)}`}
                          >
                            {item.label}
                          </a>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </Show>
              <a
                href="/about"
                rel="external"
                onClick={() => setMobileOpen(false)}
                class={`block rounded-lg px-4 py-2.5 text-sm font-medium transition-colors duration-200 ${active("/about")}`}
              >
                About
              </a>
            </Show>
            <div class="pt-3 mt-3 border-t border-zinc-800/60 sm:hidden">
              <Show
                when={session() !== undefined}
                fallback={<div class="h-8" aria-label="Checking session" />}
              >
                <Show
                  when={session()}
                  fallback={
                    <Button
                      variant="primary"
                      size="sm"
                      class="w-full justify-center"
                      onClick={() => signIn("oidc", { callbackUrl: typeof window !== "undefined" ? window.location.href : "/" })}
                    >
                      Log In
                    </Button>
                  }
                >
                  <div class="flex flex-col gap-2">
                    <Button type="button" variant="secondary" onClick={() => setSettingsOpen(true)} aria-label="Open user profile">
                      <span>{namespace() ? `@${namespace()}` : session()?.user?.name || session()?.user?.sub || "Profile"}</span>
                      <Show when={(profileData()?.allGrants?.length || 0) > 0 || profileData()?.isSimulating}>
                        <Badge variant={profileData()?.isSimulating ? "amber" : "purple"} class="ml-2">
                          {profileData()?.activeGrants?.length || 0}/{profileData()?.allGrants?.length || 0} groups
                        </Badge>
                      </Show>
                    </Button>
                    <Show when={profileData()?.isSimulating}>
                      <Button type="button" variant="secondary" size="sm" onClick={quickResetGroups} class="w-full justify-center border-amber-500/50 bg-amber-500/20 text-amber-200">
                        Reset All Groups
                      </Button>
                    </Show>
                    <Button
                      variant="secondary"
                      size="sm"
                      class="w-full justify-center"
                      onClick={() => signOut()}
                    >
                      Logout
                    </Button>
                  </div>
                </Show>
              </Show>
            </div>
          </div>
        </div>
      </Show>
    </nav>
      <Show when={settingsOpen()}>
        <Suspense>
          <UserProfileModal
            onClose={() => setSettingsOpen(false)}
            onUpdated={(next) => {
              setProfileData(next);
              setNamespace(next.namespace || "");
            }}
          />
        </Suspense>
      </Show>
      {/* Mobile bottom navigation - smartphones only */}
      <div class="fixed bottom-0 left-0 right-0 z-50 bg-zinc-950/95 backdrop-blur-xl border-t border-zinc-800/80 sm:hidden">
        <div class="flex items-center justify-around py-2 px-2">
          <a
            href="/library"
            rel="external"
            class={`flex flex-col items-center gap-0.5 px-3 py-1 rounded-lg text-[10px] font-medium transition-colors ${activeMobile('/library')}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>
            Library
          </a>
          <Show when={session()}>
            <a
              href="/approvals"
              rel="external"
              class={`relative flex flex-col items-center gap-0.5 px-3 py-1 rounded-lg text-[10px] font-medium transition-colors ${activeMobile('/approvals')}`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 11l3 3L22 4"></path><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>
              Approvals
              <Show when={pendingApprovalsCount() > 0}>
                <span class="absolute -top-0.5 right-1 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-[#050508] text-[9px] font-extrabold flex items-center justify-center">
                  {pendingApprovalsCount()}
                </span>
              </Show>
            </a>
          </Show>
          <a
            href="/"
            rel="external"
            class={`flex flex-col items-center gap-0.5 px-3 py-1 rounded-lg text-[10px] font-medium transition-colors ${activeMobile('/')}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline></svg>
            Home
          </a>
          <a
            href="/about"
            rel="external"
            class={`flex flex-col items-center gap-0.5 px-3 py-1 rounded-lg text-[10px] font-medium transition-colors ${activeMobile('/about')}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>
            About
          </a>
        </div>
      </div>
    </>
  );
}
