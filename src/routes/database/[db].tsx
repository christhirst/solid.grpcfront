import { createMemo, createSignal, onCleanup, Show, For } from "solid-js";
import { createClientResource } from "~/lib/clientResource";
import { useParams, A } from "@solidjs/router";
import { isServer } from "solid-js/web";
import { createSolidTable, getCoreRowModel, flexRender } from "@tanstack/solid-table";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Copy,
  KeyRound,
  List,
  Loader2,
  Plus,
  Radio,
  TableProperties,
  Type,
} from "lucide-solid";
import { Badge } from "~/components/ui/badge";
import {
  computeTableColumns,
  type TableFieldSchema,
  type TableSchemaDetails,
  type TableSchemaSummary,
} from "~/lib/surrealSchema";

interface TablesPayload {
  names: string[];
  summaries: Record<string, TableSchemaSummary>;
}

export default function DatabaseViewer() {
  const params = useParams();
  const dbName = () => params.db || "";

  const [selectedTable, setSelectedTable] = createSignal<string>("");
  const [jsonInput, setJsonInput] = createSignal("{\n  \n}");
  const [isAdding, setIsAdding] = createSignal(false);
  const [isSubmitting, setIsSubmitting] = createSignal(false);
  const [showSchema, setShowSchema] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal("");
  const [copied, setCopied] = createSignal(false);
  const [isLive, setIsLive] = createSignal(false);
  const [liveEvents, setLiveEvents] = createSignal<any[]>([]);

  let activeEventSource: EventSource | null = null;

  const stopLiveStream = () => {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    setIsLive(false);
  };

  onCleanup(() => {
    stopLiveStream();
  });

  const selectTable = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (trimmed !== selectedTable() && isLive()) {
      stopLiveStream();
    }
    setSelectedTable(trimmed);
  };

  const toggleLiveQuery = () => {
    if (isLive()) {
      stopLiveStream();
    } else {
      setIsLive(true);
      setLiveEvents([]);
      const table = selectedTable() || "workflow_run";
      const es = new EventSource(
        `/api/database/${encodeURIComponent(dbName())}/live?table=${encodeURIComponent(table)}`
      );
      activeEventSource = es;

      es.onmessage = (e) => {
        try {
          const parsed = JSON.parse(e.data);
          setLiveEvents((prev) => [parsed, ...prev.slice(0, 49)]);
          refetchRecords();
        } catch {}
      };

      es.addEventListener("live", (e: any) => {
        try {
          const parsed = JSON.parse(e.data);
          setLiveEvents((prev) => [parsed, ...prev.slice(0, 49)]);
          refetchRecords();
        } catch {}
      });

      es.onerror = () => {
        es.close();
      };
    }
  };

  const fetchTables = async (shouldFetch?: string | false): Promise<TablesPayload> => {
    if (isServer || !shouldFetch) return { names: [], summaries: {} };
    try {
      const res = await fetch(`/api/database/${encodeURIComponent(shouldFetch)}/tables`);
      const json = await res.json();
      if (!json.success) return { names: [], summaries: {} };
      const names = Array.isArray(json.data) ? (json.data as string[]) : [];
      const summaries: Record<string, TableSchemaSummary> = {};
      if (Array.isArray(json.tables)) {
        for (const t of json.tables as TableSchemaSummary[]) {
          if (t?.name) summaries[t.name] = t;
        }
      }
      if (names.length > 0 && !selectedTable()) {
        setSelectedTable(names[0]);
      }
      return { names, summaries };
    } catch {
      return { names: [], summaries: {} };
    }
  };

  const [tablesPayload, { refetch: refetchTables }] = createClientResource(
    () => (isServer ? false : dbName()),
    fetchTables
  );
  const tableNames = () => tablesPayload()?.names || [];
  const getTableSummary = (name: string) => tablesPayload()?.summaries?.[name];

  const fetchSchema = async (source: { db: string; table: string } | false): Promise<TableSchemaDetails | null> => {
    if (isServer || !source) return null;
    try {
      const res = await fetch(
        `/api/database/${encodeURIComponent(source.db)}/${encodeURIComponent(source.table)}/schema`
      );
      if (!res.ok) return null;
      const json = await res.json();
      return json.success ? (json.data as TableSchemaDetails) : null;
    } catch {
      return null;
    }
  };

  const [schema, { refetch: refetchSchema }] = createClientResource(
    () => (!isServer && dbName() && selectedTable() ? { db: dbName(), table: selectedTable() } : false),
    fetchSchema
  );

  const fetchRecords = async (source: { db: string; table: string } | false) => {
    if (isServer || !source) return [];
    try {
      const res = await fetch(
        `/api/database/${encodeURIComponent(source.db)}/${encodeURIComponent(source.table)}`
      );
      const json = await res.json();
      return json.success && Array.isArray(json.data) ? (json.data as any[]) : [];
    } catch {
      return [];
    }
  };

  const [records, { refetch: refetchRecords }] = createClientResource(
    () => (!isServer && dbName() && selectedTable() ? { db: dbName(), table: selectedTable() } : false),
    fetchRecords
  );

  const activeMode = createMemo(() => {
    const s = schema();
    if (s) return s.mode;
    return getTableSummary(selectedTable())?.mode || "schemaless";
  });

  const activeComment = createMemo(() => {
    const s = schema();
    if (s?.comment) return s.comment;
    return getTableSummary(selectedTable())?.comment;
  });

  const fieldSchemaMap = createMemo(() => {
    const map: Record<string, TableFieldSchema> = {};
    const fields = schema()?.fields || [];
    for (const f of fields) {
      map[f.name] = f;
    }
    return map;
  });

  const handleAddData = async () => {
    setErrorMsg("");
    const query = jsonInput().trim();
    if (!query) {
      setErrorMsg("Query cannot be empty");
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await fetch(`/api/database/${encodeURIComponent(dbName())}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const json = await res.json();
      if (json.success) {
        setIsAdding(false);
        setJsonInput("");
        refetchRecords();
        refetchTables();
        refetchSchema();
      } else {
        setErrorMsg(json.error || "Failed to execute query");
      }
    } catch (e: any) {
      setErrorMsg(e.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const DataGrid = () => {
    const data = createMemo(() => records() || []);
    const effectiveCols = createMemo(() => computeTableColumns(schema(), data()));

    const table = createSolidTable({
      get data() {
        return data();
      },
      get columns() {
        const cols = effectiveCols();
        if (!cols.length) {
          const d = data();
          if (!Array.isArray(d) || !d[0]) return [];
          if (typeof d[0] !== "object") {
            return [{ id: "value", header: "Value", accessorFn: (r: any) => r }];
          }
          return [];
        }
        return cols.map((k) => ({
          accessorKey: k,
          header: k,
          cell: (info: any) => {
            const v = info.getValue();
            if (v === undefined || v === null) return "";
            return typeof v === "object" ? JSON.stringify(v) : String(v);
          },
        }));
      },
      getCoreRowModel: getCoreRowModel(),
    });

    return (
      <div class="overflow-auto max-h-[600px] rounded-xl border border-[#2a2a3a] bg-[#0a0a0f] shadow-lg custom-scrollbar">
        <table class="w-full text-left text-sm text-[#c8c8d8]">
          <thead class="bg-[#1a1a24] text-[#8b8b9e] sticky top-0 shadow-sm z-10">
            <For each={table.getHeaderGroups()}>
              {(hg) => (
                <tr>
                  <For each={hg.headers}>
                    {(h) => {
                      const colName = () => String(h.column.id || "");
                      const fieldDef = () => fieldSchemaMap()[colName()];
                      return (
                        <th class="px-4 py-3 font-semibold border-b border-[#2a2a3e] whitespace-nowrap align-top">
                          <div class="uppercase text-xs tracking-wider">
                            {h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}
                          </div>
                          <Show when={fieldDef()}>
                            {(fd) => (
                              <div class="mt-0.5 font-mono text-[10px] font-normal lowercase text-blue-300/80">
                                {fd().type}
                              </div>
                            )}
                          </Show>
                        </th>
                      );
                    }}
                  </For>
                </tr>
              )}
            </For>
          </thead>
          <tbody class="divide-y divide-[#1e1e2e]">
            <Show when={data().length === 0}>
              <tr>
                <td
                  colSpan={Math.max(effectiveCols().length, 1)}
                  class="text-center py-8 text-[#5b5b6e] italic"
                >
                  No records found in {selectedTable()}.
                </td>
              </tr>
            </Show>
            <For each={table.getRowModel().rows}>
              {(row) => (
                <tr class="hover:bg-[#1a1a24]/60 transition-colors">
                  <For each={row.getVisibleCells()}>
                    {(cell) => (
                      <td
                        class="px-4 py-2 border-b border-[#1e1e2e]/50 max-w-[300px] truncate"
                        title={String(cell.getValue() ?? "")}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    )}
                  </For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <main class="mx-auto max-w-7xl 2xl:max-w-[90rem] px-4 sm:px-6 py-12 text-white">
      <div class="mb-8 flex items-center justify-between">
        <div class="flex items-center gap-4">
          <A href="/database" class="text-[#8b8b9e] hover:text-white flex items-center gap-1 transition-colors">
            <ChevronLeft size={18} aria-hidden="true" />
            Back
          </A>
          <h1 class="text-3xl font-extrabold tracking-tight">
            Database: <span class="text-blue-400">{dbName()}</span>
          </h1>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-4 gap-8">
        {/* Sidebar: Tables */}
        <div class="col-span-1 space-y-4">
          <div class="card p-4">
            <h2 class="text-sm font-bold text-[#8b8b9e] uppercase tracking-wider mb-4 flex items-center gap-2">
              <List size={16} aria-hidden="true" />
              Tables
            </h2>
            <Show when={tablesPayload.loading}>
              <div class="animate-pulse h-8 bg-[#1e1e2e] rounded w-full mb-2"></div>
              <div class="animate-pulse h-8 bg-[#1e1e2e] rounded w-4/5"></div>
            </Show>
            <div class="flex flex-col gap-1">
              <For each={tableNames()}>
                {(table) => {
                  const summary = () => getTableSummary(table);
                  const isSchemafull = () => summary()?.mode === "schemafull";
                  const isSelected = () => selectedTable() === table;
                  return (
                    <button
                      class={`text-left px-3 py-2 rounded-lg text-sm font-medium transition-all flex items-center justify-between gap-2 ${
                        isSelected()
                          ? "bg-blue-600 text-white shadow-md shadow-blue-500/20 translate-x-1"
                          : "text-white hover:bg-[#1e1e2e] hover:translate-x-1"
                      }`}
                      title={summary()?.comment || (isSchemafull() ? "SCHEMAFULL" : "SCHEMALESS")}
                      onClick={() => selectTable(table)}
                    >
                      <span class="truncate">{table}</span>
                      <Badge
                        variant={isSchemafull() ? (isSelected() ? "default" : "purple") : "neutral"}
                        size="sm"
                        class="shrink-0 text-[9px] uppercase"
                      >
                        <Show when={isSchemafull()} fallback="SL">
                          SF
                        </Show>
                      </Badge>
                    </button>
                  );
                }}
              </For>
              <Show when={!tablesPayload.loading && tableNames().length === 0}>
                <p class="text-xs text-[#5b5b6e] italic">
                  No tables created yet. Add data to create one implicitly.
                </p>
              </Show>
            </div>

            {/* Quick manual table selection for purely new setups */}
            <div class="mt-4 pt-4 border-t border-[#2a2a3a]">
              <input
                type="text"
                placeholder="Or type table name..."
                class="w-full rounded-md border border-[#2a2a3a] bg-[#0a0a0f] p-2 text-xs text-white focus:border-blue-500 outline-none"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    selectTable(e.currentTarget.value);
                  }
                }}
              />
            </div>
          </div>
        </div>

        {/* Content: Records & Schema */}
        <div class="col-span-1 lg:col-span-3 space-y-6">
          <Show
            when={selectedTable()}
            fallback={
              <div class="rounded-xl border border-dashed border-[#2a2a3a] py-20 text-center bg-[#0a0a0f]/50">
                <p class="text-[#8b8b9e]">
                  Select a table from the sidebar or type a new table name to begin.
                </p>
              </div>
            }
          >
            <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
              <div class="space-y-1">
                <div class="flex flex-wrap items-center gap-2.5">
                  <h2 class="text-xl font-bold flex items-center gap-2">
                    Table: <span class="text-blue-300 font-mono">{selectedTable()}</span>
                  </h2>
                  <Badge
                    variant={activeMode() === "schemafull" ? "purple" : "neutral"}
                    size="sm"
                    class="uppercase"
                  >
                    {activeMode()}
                  </Badge>
                </div>
                <Show when={activeComment()}>
                  <p class="text-sm text-[#9b9bae]">{activeComment()}</p>
                </Show>
              </div>

              <div class="flex flex-wrap items-center gap-2.5">
                <button
                  onClick={() => setShowSchema((prev) => !prev)}
                  class="btn-primary text-sm flex items-center gap-2 bg-[#2a2a3e] hover:bg-[#3a3a52] shadow-none border border-[#3a3a52]"
                >
                  <TableProperties size={15} aria-hidden="true" />
                  Schema
                  <Show when={showSchema()} fallback={<ChevronDown size={14} aria-hidden="true" />}>
                    <ChevronUp size={14} aria-hidden="true" />
                  </Show>
                </button>
                <button
                  onClick={toggleLiveQuery}
                  class={`btn-primary text-sm flex items-center gap-2 ${
                    isLive()
                      ? "bg-purple-600 hover:bg-purple-700 shadow-purple-500/20"
                      : "bg-[#3b82f6] hover:bg-[#2563eb] shadow-[#3b82f6]/20"
                  }`}
                >
                  <Radio size={15} aria-hidden="true" />
                  {isLive() ? "Live Stream ON" : "Start Live Stream"}
                </button>
                <button
                  onClick={() => {
                    const data = records() || [];
                    navigator.clipboard.writeText(JSON.stringify(data, null, 2));
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                  class="btn-primary text-sm flex items-center gap-2 bg-[#4b5563] hover:bg-[#374151] shadow-[#4b5563]/20"
                >
                  <Show when={copied()} fallback={<Copy size={16} aria-hidden="true" />}>
                    <Check size={16} class="text-emerald-400" aria-hidden="true" />
                  </Show>
                  {copied() ? "Copied!" : "Copy All"}
                </button>
                <button
                  onClick={() => setIsAdding(!isAdding())}
                  class="btn-primary text-sm flex items-center gap-2 bg-[#10b981] hover:bg-[#059669] shadow-[#10b981]/20"
                >
                  <Plus size={16} aria-hidden="true" />
                  {isAdding() ? "Cancel" : "Add/Execute Record (Raw)"}
                </button>
              </div>
            </div>

            {/* Compact schema bar / collapsible details panel */}
            <div class="rounded-xl border border-[#2a2a3a] bg-[#14141f] overflow-hidden">
              <button
                type="button"
                class="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-[#1a1a2a] transition-colors"
                onClick={() => setShowSchema((prev) => !prev)}
              >
                <div class="flex flex-wrap items-center gap-2 text-xs text-[#9b9bae]">
                  <TableProperties size={14} class="text-purple-300" aria-hidden="true" />
                  <span class="font-semibold text-white">Table Schema</span>
                  <Show when={schema.loading}>
                    <Loader2 size={12} class="animate-spin text-[#8b8b9e]" aria-hidden="true" />
                  </Show>
                  <Show when={!schema.loading && schema()}>
                    {(s) => (
                      <>
                        <Badge variant="outline" size="sm">
                          {s().fields.length} field{s().fields.length === 1 ? "" : "s"}
                        </Badge>
                        <Badge variant="outline" size="sm">
                          {s().indexes.length} index{s().indexes.length === 1 ? "" : "es"}
                        </Badge>
                      </>
                    )}
                  </Show>
                  <Show when={!schema.loading && !schema()}>
                    <span class="italic text-[#6b6b7e]">No schema metadata available</span>
                  </Show>
                </div>
                <Show when={showSchema()} fallback={<ChevronDown size={15} class="text-[#8b8b9e]" aria-hidden="true" />}>
                  <ChevronUp size={15} class="text-[#8b8b9e]" aria-hidden="true" />
                </Show>
              </button>

              <Show when={showSchema()}>
                <div class="border-t border-[#2a2a3a] p-4 space-y-5">
                  <Show when={schema.loading}>
                    <div class="flex items-center gap-2 text-xs text-[#8b8b9e]">
                      <Loader2 size={14} class="animate-spin" aria-hidden="true" />
                      Loading schema...
                    </div>
                  </Show>

                  <Show when={!schema.loading && schema()}>
                    {(s) => (
                      <>
                        <div>
                          <h3 class="text-xs font-bold uppercase tracking-wider text-[#8b8b9e] mb-2">
                            Fields
                          </h3>
                          <Show
                            when={s().fields.length > 0}
                            fallback={
                              <p class="text-xs italic text-[#6b6b7e]">
                                No explicit fields defined on this table.
                              </p>
                            }
                          >
                            <div class="overflow-x-auto rounded-lg border border-[#2a2a3a] bg-[#0a0a0f]">
                              <table class="w-full text-left text-xs text-[#c8c8d8]">
                                <thead class="bg-[#1a1a24] text-[#8b8b9e] uppercase text-[10px] tracking-wider">
                                  <tr>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Name</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Type</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Optional</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Default</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Assert</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Comment</th>
                                  </tr>
                                </thead>
                                <tbody class="divide-y divide-[#1e1e2e]">
                                  <For each={s().fields}>
                                    {(field) => (
                                      <tr class="hover:bg-[#1a1a24]/40">
                                        <td class="px-3 py-2 font-mono text-white whitespace-nowrap">
                                          {field.name}
                                        </td>
                                        <td class="px-3 py-2 font-mono text-blue-300 whitespace-nowrap">
                                          {field.type}
                                        </td>
                                        <td class="px-3 py-2 whitespace-nowrap">
                                          <Badge
                                            variant={field.optional ? "neutral" : "amber"}
                                            size="sm"
                                          >
                                            {field.optional ? "optional" : "required"}
                                          </Badge>
                                        </td>
                                        <td class="px-3 py-2 font-mono text-emerald-300/90 max-w-[180px] truncate" title={field.defaultExpr || ""}>
                                          {field.defaultExpr || "—"}
                                        </td>
                                        <td class="px-3 py-2 font-mono text-purple-300/90 max-w-[220px] truncate" title={field.assertExpr || ""}>
                                          {field.assertExpr || "—"}
                                        </td>
                                        <td class="px-3 py-2 text-[#9b9bae] max-w-[220px] truncate" title={field.comment || ""}>
                                          {field.comment || "—"}
                                        </td>
                                      </tr>
                                    )}
                                  </For>
                                </tbody>
                              </table>
                            </div>
                          </Show>
                        </div>

                        <div>
                          <h3 class="text-xs font-bold uppercase tracking-wider text-[#8b8b9e] mb-2 flex items-center gap-1.5">
                            <KeyRound size={12} aria-hidden="true" />
                            Indexes
                          </h3>
                          <Show
                            when={s().indexes.length > 0}
                            fallback={
                              <p class="text-xs italic text-[#6b6b7e]">
                                No indexes defined on this table.
                              </p>
                            }
                          >
                            <div class="overflow-x-auto rounded-lg border border-[#2a2a3a] bg-[#0a0a0f]">
                              <table class="w-full text-left text-xs text-[#c8c8d8]">
                                <thead class="bg-[#1a1a24] text-[#8b8b9e] uppercase text-[10px] tracking-wider">
                                  <tr>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Name</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Columns</th>
                                    <th class="px-3 py-2 border-b border-[#2a2a3e]">Constraint</th>
                                  </tr>
                                </thead>
                                <tbody class="divide-y divide-[#1e1e2e]">
                                  <For each={s().indexes}>
                                    {(idx) => (
                                      <tr class="hover:bg-[#1a1a24]/40">
                                        <td class="px-3 py-2 font-mono text-white whitespace-nowrap">
                                          {idx.name}
                                        </td>
                                        <td class="px-3 py-2 font-mono text-blue-300">
                                          {idx.columns.join(", ") || "—"}
                                        </td>
                                        <td class="px-3 py-2 whitespace-nowrap">
                                          <Show
                                            when={idx.unique}
                                            fallback={
                                              <Badge variant="neutral" size="sm">
                                                INDEX
                                              </Badge>
                                            }
                                          >
                                            <Badge variant="success" size="sm">
                                              UNIQUE
                                            </Badge>
                                          </Show>
                                        </td>
                                      </tr>
                                    )}
                                  </For>
                                </tbody>
                              </table>
                            </div>
                          </Show>
                        </div>
                      </>
                    )}
                  </Show>
                </div>
              </Show>
            </div>

            <Show when={isLive()}>
              <div class="card p-4 border border-purple-500/30 bg-purple-950/20">
                <div class="flex items-center justify-between mb-2">
                  <span class="text-xs font-bold uppercase tracking-wider text-purple-300 flex items-center gap-2">
                    <span class="inline-block w-2 h-2 rounded-full bg-purple-400 animate-ping"></span>
                    SurrealDB Live Query Stream ({selectedTable()})
                  </span>
                  <span class="text-xs text-purple-400">{liveEvents().length} deltas received</span>
                </div>
                <div class="max-h-48 overflow-y-auto font-mono text-xs space-y-1 custom-scrollbar bg-[#0a0a0f] p-3 rounded-lg border border-purple-900/50">
                  <For each={liveEvents()}>
                    {(evt) => (
                      <div class="flex items-start gap-2 border-b border-[#1e1e2e] pb-1 text-slate-300">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-900/60 text-purple-200">
                          {evt.action || "LIVE"}
                        </span>
                        <span class="truncate">{JSON.stringify(evt.result || evt)}</span>
                      </div>
                    )}
                  </For>
                  <Show when={liveEvents().length === 0}>
                    <p class="text-purple-400/60 italic text-xs">Waiting for live table changes...</p>
                  </Show>
                </div>
              </div>
            </Show>

            <Show when={isAdding()}>
              <div class="card p-5 border border-[#10b981]/30 bg-[#10b981]/5">
                <h3 class="text-sm font-bold text-[#10b981] mb-2 flex items-center gap-2">
                  <Type size={16} aria-hidden="true" />
                  New Record (SurrealQL)
                </h3>
                <p class="text-xs text-[#8b8b9e] mb-3">
                  Write native SurrealQL to insert or manipulate records. This allows explicit type casting (like{" "}
                  <code>(37.5, -65.8)</code> for geometries, or <code>type:id</code> for nested records). Example:{" "}
                  <code>
                    CREATE {selectedTable()} CONTENT {"{ ... }"}
                  </code>
                </p>
                <textarea
                  class="w-full h-40 rounded-lg border border-[#2a2a3a] bg-[#0a0a0f] p-3 text-sm font-mono text-emerald-300 focus:border-[#10b981] outline-none custom-scrollbar"
                  placeholder={`CREATE ${selectedTable()} CONTENT {\n  ... \n};`}
                  value={jsonInput()}
                  onInput={(e) => setJsonInput(e.currentTarget.value)}
                ></textarea>
                <Show when={errorMsg()}>
                  <p class="mt-2 text-xs text-red-500 font-medium">{errorMsg()}</p>
                </Show>
                <div class="mt-3 flex justify-end">
                  <button
                    onClick={handleAddData}
                    disabled={isSubmitting()}
                    class="btn-primary bg-[#10b981] hover:bg-[#059669] text-sm flex items-center gap-2"
                  >
                    <Show when={isSubmitting()} fallback="Execute Query">
                      <Loader2 size={16} class="animate-spin text-white" aria-hidden="true" />
                      Inserting...
                    </Show>
                  </button>
                </div>
              </div>
            </Show>

            <Show when={records.loading}>
              <div class="flex justify-center p-12">
                <Loader2 size={32} class="animate-spin text-blue-500" aria-hidden="true" />
              </div>
            </Show>
            <Show when={!records.loading && records()}>
              <DataGrid />
            </Show>
          </Show>
        </div>
      </div>
    </main>
  );
}
