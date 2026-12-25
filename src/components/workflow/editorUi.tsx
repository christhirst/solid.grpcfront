import {
  createContext,
  createEffect,
  createSignal,
  For,
  JSX,
  onCleanup,
  Show,
  splitProps,
  useContext,
} from "solid-js";
import { isServer } from "solid-js/web";
import { Check, ChevronDown, ChevronRight } from "lucide-solid";

/** Shared neutral design tokens for the workflow editor and graph canvas. */
export const wf = {
  pageBg: "bg-[#0a0a0f]",
  surface: "bg-[#101018]",
  surfaceHeader: "bg-[#0e0e16]/95",
  field: "bg-[#0c0c14]",
  border: "border-white/[0.08]",
  borderHover: "hover:border-white/[0.16]",
  panel: "rounded-xl border border-white/[0.08] bg-[#101018]",
  card: "rounded-lg border border-white/[0.08] bg-[#0c0c14]",
  input:
    "w-full bg-[#0c0c14] border border-white/[0.08] hover:border-white/[0.14] focus:border-purple-500/60 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 outline-none transition-colors",
  select:
    "bg-[#0c0c14] border border-white/[0.08] hover:border-white/[0.14] focus:border-purple-500/60 rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 outline-none transition-colors",
  label: "text-[11px] font-medium text-zinc-400",
  sectionLabel: "text-[11px] font-semibold uppercase tracking-wider text-zinc-400",
  callout: "rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-2 text-xs text-zinc-300",
};

export interface StatusDotProps {
  status: "success" | "error" | "warning" | "running" | "idle";
  pulse?: boolean;
  class?: string;
  title?: string;
}

export function StatusDot(props: StatusDotProps) {
  const colorClass = () => {
    switch (props.status) {
      case "success":
        return "bg-emerald-400";
      case "error":
        return "bg-rose-400";
      case "warning":
        return "bg-amber-400";
      case "running":
        return "bg-blue-400";
      case "idle":
      default:
        return "bg-zinc-500";
    }
  };

  return (
    <span
      class={`relative inline-flex h-2 w-2 shrink-0 ${props.class || ""}`}
      title={props.title}
      aria-label={props.title}
    >
      <Show when={props.pulse}>
        <span
          class={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${colorClass()}`}
        />
      </Show>
      <span class={`relative inline-flex rounded-full h-2 w-2 ${colorClass()}`} />
    </span>
  );
}

export interface IconButtonProps extends Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "title"> {
  label: string;
  variant?: "ghost" | "subtle" | "danger";
  size?: "sm" | "md";
}

export function IconButton(props: IconButtonProps) {
  const [local, rest] = splitProps(props, ["label", "variant", "size", "class", "children"]);

  const variantClass = () => {
    switch (local.variant) {
      case "subtle":
        return "border border-white/[0.08] bg-[#0c0c14] text-zinc-300 hover:text-white hover:border-white/[0.16] hover:bg-white/[0.06]";
      case "danger":
        return "text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10";
      case "ghost":
      default:
        return "text-zinc-400 hover:text-white hover:bg-white/[0.07]";
    }
  };

  const sizeClass = () => (local.size === "sm" ? "h-6 w-6 rounded-md" : "h-8 w-8 rounded-lg");

  return (
    <button
      type="button"
      title={local.label}
      aria-label={local.label}
      class={`inline-flex items-center justify-center shrink-0 transition-colors disabled:opacity-35 disabled:cursor-not-allowed ${sizeClass()} ${variantClass()} ${local.class || ""}`}
      {...rest}
    >
      {local.children}
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  title?: string;
  icon?: JSX.Element;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  size?: "xs" | "sm";
  class?: string;
}

export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>) {
  const itemPad = () =>
    props.size === "xs" ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs";

  return (
    <div
      class={`inline-flex items-center rounded-lg border border-white/[0.08] bg-[#0c0c14] p-0.5 shrink-0 ${props.class || ""}`}
    >
      <For each={props.options}>
        {(opt) => {
          const active = () => props.value === opt.value;
          return (
            <button
              type="button"
              title={opt.title}
              aria-pressed={active()}
              onClick={() => props.onChange(opt.value)}
              class={`inline-flex items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-all ${itemPad()} ${
                active()
                  ? "bg-white/[0.12] text-white shadow-sm"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Show when={opt.icon}>{opt.icon}</Show>
              <span>{opt.label}</span>
            </button>
          );
        }}
      </For>
    </div>
  );
}

export interface SectionProps {
  title: string;
  description?: string;
  badge?: JSX.Element;
  summary?: JSX.Element;
  actions?: JSX.Element;
  collapsible?: boolean;
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  class?: string;
  bodyClass?: string;
  children: JSX.Element;
}

export function Section(props: SectionProps) {
  const [internalOpen, setInternalOpen] = createSignal(props.defaultOpen ?? true);

  const isOpen = () => {
    if (!props.collapsible) return true;
    return props.open !== undefined ? props.open : internalOpen();
  };

  const toggle = () => {
    const next = !isOpen();
    if (props.open === undefined) setInternalOpen(next);
    props.onToggle?.(next);
  };

  return (
    <div class={`rounded-xl border border-white/[0.08] bg-[#101018] ${props.class || ""}`}>
      <Show
        when={props.collapsible}
        fallback={
          <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-b border-white/[0.06]">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <span class="text-xs font-semibold text-zinc-200">{props.title}</span>
              <Show when={props.badge}>{props.badge}</Show>
              <Show when={props.description}>
                <span class="text-[11px] text-zinc-500">{props.description}</span>
              </Show>
            </div>
            <Show when={props.actions}>
              <div class="flex items-center gap-1.5 shrink-0">{props.actions}</div>
            </Show>
          </div>
        }
      >
        <div class={`flex items-center justify-between gap-2 px-3.5 py-2.5 ${isOpen() ? "border-b border-white/[0.06]" : ""}`}>
          <button
            type="button"
            onClick={toggle}
            aria-expanded={isOpen()}
            class="flex items-center gap-1.5 min-w-0 flex-1 text-left group"
          >
            <span class="text-zinc-500 group-hover:text-zinc-300 transition-colors shrink-0">
              <Show when={isOpen()} fallback={<ChevronRight size={14} />}>
                <ChevronDown size={14} />
              </Show>
            </span>
            <span class="text-xs font-semibold text-zinc-200 group-hover:text-white transition-colors truncate">
              {props.title}
            </span>
            <Show when={props.badge}>{props.badge}</Show>
            <Show when={!isOpen() && props.summary}>
              <span class="text-[11px] text-zinc-500 truncate ml-1">{props.summary}</span>
            </Show>
            <Show when={isOpen() && props.description}>
              <span class="text-[11px] text-zinc-500 truncate ml-1 hidden sm:inline">
                {props.description}
              </span>
            </Show>
          </button>
          <Show when={props.actions}>
            <div class="flex items-center gap-1.5 shrink-0">{props.actions}</div>
          </Show>
        </div>
      </Show>
      <Show when={isOpen()}>
        <div class={props.bodyClass || "p-3.5 space-y-3"}>{props.children}</div>
      </Show>
    </div>
  );
}

interface MenuContextValue {
  close: () => void;
  preserveFocus: () => boolean;
}

const MenuContext = createContext<MenuContextValue>();

export interface MenuProps {
  trigger: (api: { open: boolean; toggle: () => void }) => JSX.Element;
  align?: "start" | "end";
  /** When true (default), trigger & menu items call preventDefault on mousedown to keep focus in the last active input. */
  preserveFocus?: boolean;
  panelClass?: string;
  class?: string;
  children: JSX.Element;
}

export function Menu(props: MenuProps) {
  const [open, setOpen] = createSignal(false);
  let rootRef: HTMLDivElement | undefined;

  const preserveFocus = () => props.preserveFocus ?? true;
  const close = () => setOpen(false);
  const toggle = () => setOpen((prev) => !prev);

  createEffect(() => {
    if (isServer || !open()) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef && !rootRef.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    onCleanup(() => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    });
  });

  return (
    <div
      ref={(el) => {
        rootRef = el;
      }}
      class={`relative inline-flex ${props.class || ""}`}
    >
      {props.trigger({ open: open(), toggle })}
      <Show when={open()}>
        <MenuContext.Provider value={{ close, preserveFocus }}>
          <div
            role="menu"
            class={`absolute top-full mt-1.5 min-w-[210px] rounded-xl border border-white/[0.1] bg-[#14141f] shadow-2xl shadow-black/60 py-1 z-50 ${
              props.align === "end" ? "right-0" : "left-0"
            } ${props.panelClass || ""}`}
          >
            {props.children}
          </div>
        </MenuContext.Provider>
      </Show>
    </div>
  );
}

export interface MenuItemProps {
  onSelect: () => void;
  icon?: JSX.Element;
  hint?: string;
  right?: JSX.Element;
  disabled?: boolean;
  destructive?: boolean;
  keepOpen?: boolean;
  title?: string;
  class?: string;
  children: JSX.Element;
}

export function MenuItem(props: MenuItemProps) {
  const ctx = useContext(MenuContext);

  const handleMouseDown = (e: MouseEvent) => {
    if (ctx?.preserveFocus() ?? true) {
      e.preventDefault();
    }
  };

  const handleClick = () => {
    if (props.disabled) return;
    props.onSelect();
    if (!props.keepOpen) ctx?.close();
  };

  return (
    <button
      type="button"
      role="menuitem"
      disabled={props.disabled}
      title={props.title}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      class={`w-full text-left px-3 py-1.5 text-xs flex items-center justify-between gap-2.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        props.destructive
          ? "text-rose-400 hover:bg-rose-500/10 hover:text-rose-300"
          : "text-zinc-200 hover:bg-white/[0.06] hover:text-white"
      } ${props.class || ""}`}
    >
      <span class="flex items-center gap-2 min-w-0">
        <Show when={props.icon}>
          <span class={`shrink-0 ${props.destructive ? "text-rose-400" : "text-zinc-400"}`}>
            {props.icon}
          </span>
        </Show>
        <span class="truncate">{props.children}</span>
      </span>
      <Show when={props.right || props.hint}>
        <span class="shrink-0 flex items-center gap-1.5 text-[11px] font-mono text-zinc-500">
          {props.right}
          <Show when={props.hint}>{props.hint}</Show>
        </span>
      </Show>
    </button>
  );
}

export interface MenuCheckboxProps {
  checked: boolean;
  onToggle: () => void;
  title?: string;
  disabled?: boolean;
  children: JSX.Element;
}

export function MenuCheckbox(props: MenuCheckboxProps) {
  const ctx = useContext(MenuContext);

  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={props.checked}
      disabled={props.disabled}
      title={props.title}
      onMouseDown={(e) => {
        if (ctx?.preserveFocus() ?? true) e.preventDefault();
      }}
      onClick={() => {
        if (props.disabled) return;
        props.onToggle();
        ctx?.close();
      }}
      class="w-full text-left px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/[0.06] hover:text-white flex items-center justify-between gap-2.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
    >
      <span class="truncate">{props.children}</span>
      <span
        class={`inline-flex h-4 w-4 items-center justify-center rounded border shrink-0 transition-colors ${
          props.checked
            ? "bg-purple-600 border-purple-500 text-white"
            : "border-white/[0.15] bg-[#0c0c14] text-transparent"
        }`}
      >
        <Check size={11} />
      </span>
    </button>
  );
}

export function MenuSeparator() {
  return <div class="my-1 h-px bg-white/[0.08]" role="separator" />;
}

export function MenuLabel(props: { hint?: string; class?: string; children: JSX.Element }) {
  return (
    <div class={`px-3 py-1 flex items-center justify-between gap-2 ${props.class || ""}`}>
      <span class="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
        {props.children}
      </span>
      <Show when={props.hint}>
        <span class="text-[11px] text-zinc-500">{props.hint}</span>
      </Show>
    </div>
  );
}
