"use client"

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Check, ChevronDown, Search } from "lucide-react"

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

export interface TagOption {
  id: string
  name: string
  color?: string | null
}

/**
 * Searchable tag picker that stores the tag's id but only ever shows its
 * name + colour, so builder users never have to copy a raw UUID.
 *
 * A saved id that no longer matches an existing tag (deleted since) is
 * still shown — labelled as unknown — so opening an old flow/automation
 * does not silently drop its value.
 */
export function TagCombobox({
  tags,
  value,
  onChange,
  placeholder,
  className,
}: {
  tags: TagOption[]
  value: string
  onChange: (id: string) => void
  placeholder: string
  className?: string
}) {
  const t = useTranslations("UiPrimitives.tagPicker")
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")

  const selected = tags.find((tg) => tg.id === value)
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? tags.filter((tg) => tg.name.toLowerCase().includes(q)) : tags
  }, [tags, query])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery("")
      }}
    >
      <PopoverTrigger
        className={cn(
          "flex w-full items-center gap-2 rounded-md border border-border bg-muted px-2 py-1.5 text-left text-sm text-foreground focus:border-primary focus:outline-none",
          className,
        )}
      >
        <span
          className="h-3 w-3 shrink-0 rounded-full border border-border"
          style={{ backgroundColor: selected?.color ?? "transparent" }}
          aria-hidden
        />
        <span className={cn("flex-1 truncate", !value && "text-muted-foreground")}>
          {selected ? selected.name : value ? t("unknown") : placeholder}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 gap-1.5 p-1.5">
        <div className="flex items-center gap-1.5 rounded-md border border-border px-2">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            autoFocus
            dir="auto"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("search")}
            aria-label={t("search")}
            className="h-8 w-full bg-transparent text-sm outline-none"
          />
        </div>
        <div role="listbox" className="max-h-56 overflow-y-auto">
          {filtered.length === 0 ? (
            <p className="px-2 py-3 text-center text-xs text-muted-foreground">{t("empty")}</p>
          ) : (
            filtered.map((tg) => (
              <button
                key={tg.id}
                type="button"
                role="option"
                aria-selected={tg.id === value}
                onClick={() => {
                  onChange(tg.id)
                  setOpen(false)
                  setQuery("")
                }}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted"
              >
                <span
                  className="h-3 w-3 shrink-0 rounded-full border border-border"
                  style={{ backgroundColor: tg.color ?? "transparent" }}
                  aria-hidden
                />
                <span className="flex-1 truncate">{tg.name}</span>
                {tg.id === value && <Check className="h-3.5 w-3.5 text-primary" aria-hidden />}
              </button>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
