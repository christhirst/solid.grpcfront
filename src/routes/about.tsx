import { A } from "@solidjs/router";
import { ArrowLeft } from "lucide-solid";

export default function About() {
  return (
    <main class="relative min-h-screen">
      <div class="mesh-gradient" />
      <div class="grain-overlay" />

      <div class="relative z-10 mx-auto max-w-3xl 2xl:max-w-4xl px-4 sm:px-6 py-24">
        <div class="fade-in-up delay-1">
          <h1 class="text-5xl font-extrabold tracking-tight sm:text-6xl">
            About <span class="gradient-text">SolidFlow</span>
          </h1>
        </div>

        <div class="fade-in-up delay-2 mt-8 space-y-6 text-base text-[#8b8b9e] leading-relaxed">
          <p>
            SolidFlow is a modern full-stack application template built with SolidJS and SolidStart. 
            It combines fine-grained reactivity with server-side rendering, real-time data capabilities, 
            and a premium dark-mode interface.
          </p>
          <p>
            Powered by Vite 7, Tailwind CSS 4, Connect-RPC, and Apache ECharts — everything is wired up 
            and ready for production.
          </p>
        </div>

        <div class="fade-in-up delay-3 mt-10">
          <A href="/" class="btn-primary">
            <ArrowLeft size={16} aria-hidden="true" />
            Back to Dashboard
          </A>
        </div>
      </div>
    </main>
  );
}
