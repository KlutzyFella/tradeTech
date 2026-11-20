import type { HostRoomSummary } from "@tradetech/contracts"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { api } from "@/lib/api"
import { hostKeys, useHostRooms, useHostTemplates } from "@/lib/host-queries"
import { RoomStatusBadge } from "./RoomStatusBadge"
import { TemplatesPanel } from "./TemplatesPanel"

export function RoomsScreen({ onOpen }: { onOpen: (id: string) => void }) {
  const rooms = useHostRooms()
  const queryClient = useQueryClient()
  const [name, setName] = useState("")
  const [code, setCode] = useState("")
  const [cash, setCash] = useState("1000000")
  const [templateId, setTemplateId] = useState("")
  const templates = useHostTemplates()
  const create = useMutation({
    mutationFn: () =>
      api.post<HostRoomSummary>("/host/rooms", {
        name,
        code,
        startingCashRupees: Number(cash),
        ...(templateId ? { templateId } : {}),
      }),
    onSuccess: (room) => {
      void queryClient.invalidateQueries({ queryKey: hostKeys.rooms })
      onOpen(room.id)
    },
  })
  const groups = groupRooms(rooms.data ?? [])
  const submit = (e: FormEvent) => {
    e.preventDefault()
    create.mutate()
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
      <section className="flex min-w-0 flex-col gap-5 rounded-lg border border-border bg-surface p-5">
        <h2 className="text-lg font-semibold">Your events</h2>
        {rooms.data?.length === 0 && <p className="text-sm text-muted-foreground">No events yet. Create your first one with the form.</p>}
        {groups.running.length > 0 && <RoomGroup title="Running" rooms={groups.running} onOpen={onOpen} />}
        {groups.draft.length > 0 && <RoomGroup title="Setting up" rooms={groups.draft} onOpen={onOpen} />}
        {groups.closed.length > 0 && (
          <details className="group">
            <summary className="cursor-pointer rounded-md py-1 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              Closed ({groups.closed.length})
            </summary>
            <div className="pt-2">
              <RoomGroup title="Closed" rooms={groups.closed} onOpen={onOpen} hideTitle />
            </div>
          </details>
        )}
      </section>
      <div className="flex flex-col gap-6">
        <form onSubmit={submit} className="flex flex-col gap-4 rounded-lg border border-border bg-surface p-5">
          <h2 className="text-lg font-semibold">Create an event</h2>
          <div className="grid grid-cols-2 gap-3">
            {(templates.data?.length ?? 0) > 0 && (
              <div className="col-span-2 flex flex-col gap-1.5">
                <Label htmlFor="room-template">Start from</Label>
                <select
                  id="room-template"
                  value={templateId}
                  onChange={(e) => {
                    setTemplateId(e.target.value)
                    const chosen = templates.data?.find((t) => t.id === e.target.value)
                    if (chosen) setCash(String(chosen.startingCashRupees))
                  }}
                  className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
                >
                  <option value="">A blank event</option>
                  {templates.data?.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
                {templateId && <p className="text-xs text-muted-foreground">Copies its stocks, rules and news (as drafts). Add teams after creating.</p>}
              </div>
            )}
            <div className="col-span-2 flex flex-col gap-1.5">
              <Label htmlFor="room-name">Event name</Label>
              <Input id="room-name" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="room-code">Room code</Label>
              <Input
                id="room-code"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="e.g. CUP24"
                aria-describedby="room-code-hint"
              />
              <p id="room-code-hint" className="text-xs text-muted-foreground">
                4–12 letters or digits
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="room-cash">Starting cash (₹)</Label>
              <Input id="room-cash" inputMode="numeric" value={cash} onChange={(e) => setCash(e.target.value.replace(/\D/g, ""))} className="figures" />
            </div>
          </div>
          {create.error && (
            <p role="alert" className="text-sm text-destructive">
              {create.error.message}
            </p>
          )}
          <Button type="submit" className="self-start" disabled={!name || !code || !cash || create.isPending}>
            Create event
          </Button>
        </form>
        <TemplatesPanel />
      </div>
    </div>
  )
}

const RUNNING_ORDER: Record<string, number> = { live: 0, paused: 1, practice: 2 }

/** Running events first (live, paused, practice), then ones being set up, then closed ones. */
function groupRooms(rooms: readonly HostRoomSummary[]) {
  return {
    running: rooms.filter((r) => r.status in RUNNING_ORDER).sort((a, b) => RUNNING_ORDER[a.status]! - RUNNING_ORDER[b.status]!),
    draft: rooms.filter((r) => r.status === "draft"),
    closed: rooms.filter((r) => r.status === "closed"),
  }
}

function RoomGroup({
  title,
  rooms,
  onOpen,
  hideTitle,
}: {
  title: string
  rooms: readonly HostRoomSummary[]
  onOpen: (id: string) => void
  hideTitle?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      {!hideTitle && <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>}
      <ul className="divide-y divide-border border-y border-border">
        {rooms.map((room) => (
          <li key={room.id}>
            <button
              type="button"
              onClick={() => onOpen(room.id)}
              className="-mx-2 grid w-[calc(100%+1rem)] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-0.5 rounded-md px-2 py-3 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:grid-cols-[minmax(0,1fr)_8rem_auto]"
            >
              <span className="truncate font-medium">{room.name}</span>
              <span className="figures text-sm text-muted-foreground max-sm:col-start-1 max-sm:row-start-2">Room code {room.code}</span>
              <span className="justify-self-end max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1">
                <RoomStatusBadge status={room.status} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
