import { Router } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { Suspense, ErrorBoundary, lazy } from "solid-js";
import { AlertTriangle } from "lucide-solid";
import Nav from "~/components/Nav";
import "./app.css";

const AiAgentWidget = lazy(() => import("~/components/agent/AiAgentWidget"));

function AppErrorFallback(props: { error: Error }) {
  return (
    <div class="min-h-[60vh] flex items-center justify-center px-6">
      <div class="max-w-lg w-full rounded-xl border border-red-500/30 bg-red-950/20 p-8 text-center">
        <div class="mb-4 flex justify-center text-red-400">
          <AlertTriangle size={40} aria-hidden="true" />
        </div>
        <h2 class="text-xl font-bold text-red-400 mb-2">Something went wrong</h2>
        <pre class="text-sm text-red-300/80 whitespace-pre-wrap break-words mb-6 max-h-40 overflow-auto">
          {props.error?.message || "An unexpected error occurred."}
        </pre>
        <button
          class="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-sm font-medium transition-colors"
          onClick={() => window.location.reload()}
        >
          Reload Page
        </button>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <Router
      root={props => (
        <>
          <Nav />
          <ErrorBoundary fallback={(err) => <AppErrorFallback error={err} />}>
            <Suspense fallback={<div class="min-h-[50vh] flex items-center justify-center text-sm text-[#8b8b9e]">Loading...</div>}>
              {props.children}
            </Suspense>
          </ErrorBoundary>
          <ErrorBoundary fallback={() => null}>
            <Suspense>
              <AiAgentWidget />
            </Suspense>
          </ErrorBoundary>
        </>
      )}
    >
      <FileRoutes />
    </Router>
  );
}
