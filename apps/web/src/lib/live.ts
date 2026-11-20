import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { io } from "socket.io-client"
import { toast } from "sonner"

export const queryKeys = {
  me: ["me"] as const,
  market: ["market"] as const,
  portfolio: ["portfolio"] as const,
  orders: ["orders"] as const,
  news: ["news"] as const,
  standings: ["standings"] as const,
  history: ["history"] as const,
  rules: ["rules"] as const,
}

/**
 * Subscribes to the room's change signals and refetches authoritative state.
 * Sockets never carry prices or balances; a reconnect refetches everything,
 * so a missed signal cannot leave the screen stale.
 */
/** While the socket is down, refetch what moves every this many ms so prices never silently freeze. */
const OFFLINE_POLL_MS = 5000
/** Disconnections shorter than this (a blip, a page load) don't warn the team. */
const STALE_AFTER_MS = 2000

export function useLiveUpdates(enabled: boolean): { connected: boolean; stale: boolean } {
  const queryClient = useQueryClient()
  const [connected, setConnected] = useState(false)
  const [stale, setStale] = useState(false)

  // Offline fallback: poll the moving parts, and flag the screen as possibly stale after a grace period.
  useEffect(() => {
    if (!enabled || connected) return
    const poll = setInterval(() => {
      for (const key of [queryKeys.market, queryKeys.portfolio, queryKeys.news, queryKeys.orders]) {
        void queryClient.invalidateQueries({ queryKey: key })
      }
    }, OFFLINE_POLL_MS)
    const grace = setTimeout(() => setStale(true), STALE_AFTER_MS)
    return () => {
      clearInterval(poll)
      clearTimeout(grace)
      setStale(false)
    }
  }, [enabled, connected, queryClient])

  useEffect(() => {
    if (!enabled) return
    const socket = io({ withCredentials: true })
    const refetchAll = () => {
      void queryClient.invalidateQueries()
    }
    socket.on("connect", () => {
      setConnected(true)
      refetchAll()
    })
    socket.on("disconnect", () => setConnected(false))
    socket.on("market:changed", () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.market })
      void queryClient.invalidateQueries({ queryKey: queryKeys.history })
      void queryClient.invalidateQueries({ queryKey: queryKeys.portfolio })
    })
    socket.on("news:published", () => {
      // The breaking-news strip announces it, with the headline and stocks named.
      void queryClient.invalidateQueries({ queryKey: queryKeys.news })
    })
    socket.on("orders:changed", (payload: { liquidated?: boolean }) => {
      if (payload?.liquidated) toast.warning("Your positions were closed because your account fell below the margin requirement.")
      void queryClient.invalidateQueries({ queryKey: queryKeys.orders })
      void queryClient.invalidateQueries({ queryKey: queryKeys.portfolio })
    })
    socket.on("room:status", refetchAll)
    socket.on("standings:changed", () => void queryClient.invalidateQueries({ queryKey: queryKeys.standings }))
    socket.on("portfolio:reset", refetchAll)
    return () => {
      socket.disconnect()
    }
  }, [enabled, queryClient])

  return { connected, stale }
}
