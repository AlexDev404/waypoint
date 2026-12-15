// Searchable model switcher. Servers can list hundreds of models, so the list is filtered
// by a search box and capped (LIMIT rows); recently used models are pinned at the top.
import { useMemo, useState } from "react";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "lucide-react";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxList } from "@/components/ui/combobox";
import { cn } from "@/lib/utils";

export interface ModelOption {
  value: string;
  label: string;
}

const LIMIT = 40;
const RECENT_KEY = "helmsman.recentModels";

function recentModels(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
  } catch {
    return [];
  }
}

function remember(id: string) {
  localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentModels().filter((m) => m !== id)].slice(0, 5)));
}

const matches = (m: ModelOption, q: string) => {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${m.label} ${m.value}`.toLowerCase();
  return words.every((w) => hay.includes(w));
};

export function ModelPicker({ options, value, onChange, disabled, className }: {
  options: ModelOption[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);

  // Recent first, then everything else in server order.
  const ordered = useMemo(() => {
    const recent = recentModels();
    const pinned = recent.map((id) => options.find((o) => o.value === id)).filter((o): o is ModelOption => !!o);
    return [...pinned, ...options.filter((o) => !recent.includes(o.value))];
  }, [options, open]); // eslint-disable-line react-hooks/exhaustive-deps
  const recentCount = useMemo(() => recentModels().filter((id) => options.some((o) => o.value === id)).length, [options, open]);

  const filtered = useMemo(() => (query.trim() ? ordered.filter((m) => matches(m, query)) : ordered), [ordered, query]);
  const shown = filtered.slice(0, LIMIT);
  const current = options.find((o) => o.value === value);

  return (
    <Combobox
      items={shown}
      filter={null}
      value={current ?? null}
      onValueChange={(m: ModelOption | null) => {
        if (!m) return;
        remember(m.value);
        onChange(m.value);
      }}
      itemToStringLabel={(m: ModelOption) => m.label}
      isItemEqualToValue={(a: ModelOption, b: ModelOption) => a.value === b.value}
      inputValue={query}
      onInputValueChange={setQuery}
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) setQuery("");
      }}
      disabled={disabled}
    >
      <ComboboxPrimitive.Trigger
        className={cn(
          "flex h-7 min-w-0 items-center gap-1 rounded-md px-2 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50",
          className,
        )}
        title="Switch model"
      >
        <span className="truncate">{current?.label ?? value}</span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" />
      </ComboboxPrimitive.Trigger>
      <ComboboxContent className="w-80 min-w-0">
        <div className="flex items-center gap-2 border-b px-2.5">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <ComboboxPrimitive.Input
            placeholder={`Search ${options.length} model${options.length === 1 ? "" : "s"}…`}
            className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        <ComboboxEmpty className="py-6 text-center text-sm text-muted-foreground">No models match “{query}”.</ComboboxEmpty>
        <ComboboxList>
          {(m: ModelOption, i: number) => (
            <ComboboxPrimitive.Item
              key={m.value}
              value={m}
              className={cn(
                "relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-8 pl-2 text-sm outline-none select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground",
                !query && i === recentCount && recentCount > 0 && "mt-1 border-t pt-2",
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate">{m.label}</div>
                {m.label !== m.value && <div className="truncate text-xs text-muted-foreground">{m.value}</div>}
              </div>
              {!query && i < recentCount && <span className="text-[10px] text-muted-foreground uppercase">Recent</span>}
              <ComboboxPrimitive.ItemIndicator className="absolute right-2 flex items-center">
                <CheckIcon className="size-4" />
              </ComboboxPrimitive.ItemIndicator>
            </ComboboxPrimitive.Item>
          )}
        </ComboboxList>
        {filtered.length > shown.length && (
          <div className="border-t px-2.5 py-1.5 text-xs text-muted-foreground">
            Showing {shown.length} of {filtered.length}. Type to narrow the list.
          </div>
        )}
      </ComboboxContent>
    </Combobox>
  );
}
