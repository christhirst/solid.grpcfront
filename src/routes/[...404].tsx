import { A } from "@solidjs/router";
import { ArrowLeft } from "lucide-solid";

export default function NotFound() {
  return (
    <main class="relative min-h-screen">
      <div class="mesh-gradient" />
      <div class="grain-overlay" />

      <div class="relative z-10 mx-auto flex min-h-[80vh] max-w-3xl 2xl:max-w-4xl flex-col items-center justify-center px-4 sm:px-6 text-center">
        <div class="fade-in-up delay-1">
          <p class="text-8xl font-black gradient-text">404</p>
        </div>
        <div class="fade-in-up delay-2">
          <h1 class="mt-4 text-3xl font-bold text-white">Page not found</h1>
          <p class="mt-2 text-base text-[#8b8b9e]">The page you're looking for doesn't exist or has been moved.</p>
        </div>
        <div class="fade-in-up delay-3 mt-8">
          <A href="/" class="btn-primary">
            <ArrowLeft size={16} aria-hidden="true" />
            Back to Dashboard
          </A>
        </div>
      </div>
    </main>
  );
}
