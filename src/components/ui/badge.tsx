import { JSX, splitProps } from "solid-js";

export interface BadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  variant?: "default" | "secondary" | "neutral" | "outline" | "success" | "purple" | "blue" | "sky" | "amber" | "destructive";
  size?: "default" | "sm";
}

export function Badge(props: BadgeProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "children"]);

  const variantClass = () => {
    switch (local.variant) {
      case "secondary":
        return "border-zinc-800 bg-zinc-800 text-zinc-300";
      case "neutral":
        return "border-white/[0.1] bg-white/[0.06] text-zinc-300";
      case "outline":
        return "border-zinc-700/80 bg-transparent text-zinc-300";
      case "success":
        return "border-emerald-500/30 bg-emerald-500/10 text-emerald-400";
      case "purple":
        return "border-purple-500/30 bg-purple-500/15 text-purple-300";
      case "blue":
        return "border-blue-500/30 bg-blue-500/10 text-blue-300";
      case "sky":
        return "border-sky-500/30 bg-sky-500/10 text-sky-300";
      case "amber":
        return "border-amber-500/30 bg-amber-500/10 text-amber-300";
      case "destructive":
        return "border-rose-500/30 bg-rose-500/15 text-rose-300";
      case "default":
      default:
        return "border-transparent bg-zinc-100 text-zinc-900";
    }
  };

  const sizeClass = () =>
    local.size === "sm" ? "px-1.5 py-0.5 text-[11px]" : "px-2.5 py-0.5 text-xs";

  return (
    <span
      class={`inline-flex items-center gap-1 rounded-full border font-semibold tracking-wide transition-colors ${sizeClass()} ${variantClass()} ${local.class || ""}`}
      {...rest}
    >
      {local.children}
    </span>
  );
}
