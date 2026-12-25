import { Match, Switch } from "solid-js";
import {
  BarChart3,
  CheckCircle2,
  Database,
  FlaskConical,
  GitMerge,
  Globe,
  HardDrive,
  KeyRound,
  Repeat,
  Shield,
  Shuffle,
  Sparkles,
  Table2,
  Timer,
  Zap,
} from "lucide-solid";

export interface StepTypeIconProps {
  type?: string;
  size?: number;
  class?: string;
}

/** Renders a monochrome Lucide icon for a workflow step type (never destructures props). */
export default function StepTypeIcon(props: StepTypeIconProps) {
  const s = () => props.size ?? 14;
  const cls = () => `shrink-0 ${props.class || ""}`;

  return (
    <Switch fallback={<Zap size={s()} class={cls()} aria-hidden="true" />}>
      <Match when={props.type === "rest" || props.type === "rest_stream"}>
        <Globe size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "database" || props.type === "surreal_live"}>
        <Database size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "s3"}>
        <HardDrive size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "oauth_token"}>
        <KeyRound size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "authz"}>
        <Shield size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "approval"}>
        <CheckCircle2 size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "transform"}>
        <Shuffle size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "text_transform"}>
        <FlaskConical size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "loop"}>
        <Repeat size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "join"}>
        <GitMerge size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "timer"}>
        <Timer size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "table"}>
        <Table2 size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "chart"}>
        <BarChart3 size={s()} class={cls()} aria-hidden="true" />
      </Match>
      <Match when={props.type === "infographic"}>
        <Sparkles size={s()} class={cls()} aria-hidden="true" />
      </Match>
    </Switch>
  );
}
