'use client'

import posthog from 'posthog-js'
import { PostHogProvider as PHProvider, usePostHog } from 'posthog-js/react'
import { useAuth, useUser } from '@clerk/nextjs'
import { useEffect, useRef, Suspense } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import {
  ATTRIBUTION_COOKIE,
  arrivalReferrer,
  attributionProperties,
  cookieHeaderValue,
  keepArrivalReferrer,
  rememberVisit,
} from '@/lib/referral-attribution'
import { HUMAN_CHECK_PATH } from '@/lib/human-check'
import { googleClickSignals } from '@/lib/referral-channel'
import { watchSupportWidgetGreeting } from '@/lib/posthog-support'
import { isLocalDevHost } from '@/lib/posthog-local'

const posthogKey = process.env.NEXT_PUBLIC_POSTHOG_KEY
let posthogInitialized = false

function ensurePostHog() {
  if (!posthogKey || posthogInitialized) return
  if (typeof window === 'undefined') return
  if (isLocalDevHost(window.location.hostname)) return
  posthog.init(posthogKey, {
    api_host: 'https://e.omentir.com',
    ui_host: 'https://us.posthog.com',
    capture_pageview: false,
    capture_pageleave: true,
    // The human check is a stop on the way to a page, not a page. PostHog
    // takes a session's entry page from its first event of any kind, so
    // nothing is sent from the check page. Errors still are, so a broken
    // check stays visible.
    before_send: (event) =>
      event && event.event !== '$exception' && window.location.pathname === HUMAN_CHECK_PATH
        ? null
        : event,
  })
  posthogInitialized = true
}

ensurePostHog()

function readAttributionCookie(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const prefix = `${ATTRIBUTION_COOKIE}=`
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length)
  }
  return undefined
}

/** sessionStorage can throw when the browser blocks site data. */
function tabStorage() {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function PostHogPageView() {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const posthogClient = usePostHog()
  const lastPath = useRef<string | null>(null)

  useEffect(() => {
    if (!pathname || !posthogClient || !posthogInitialized) return
    const url = pathname + (searchParams?.toString() ? `?${searchParams.toString()}` : '')
    if (url === lastPath.current) return
    lastPath.current = url

    // No page view and no landing page for the human check. It only keeps
    // where the visitor came from for the page behind it.
    if (pathname === HUMAN_CHECK_PATH) {
      keepArrivalReferrer(tabStorage(), document.referrer, window.location.origin)
      return
    }

    const pageUrl = window.location.href
    const referrer = arrivalReferrer(tabStorage(), document.referrer, window.location.origin)
    const attribution = rememberVisit(pageUrl, referrer, readAttributionCookie())
    document.cookie =
      cookieHeaderValue(attribution) + (window.location.protocol === "https:" ? "; Secure" : "")
    const properties = attributionProperties(attribution)
    const googleSignals = googleClickSignals(pageUrl, referrer)

    posthogClient.capture('$pageview', {
      $current_url: pageUrl,
      ...properties,
      ...googleSignals,
      $set: {
        channel: properties.channel,
        channel_name: properties.channel_name,
        referring_domain: properties.referring_domain,
      },
      $set_once: {
        initial_channel: properties.initial_channel,
        initial_channel_name: properties.initial_channel_name,
        initial_referring_domain: properties.initial_referring_domain,
        initial_landing_path: properties.initial_landing_path,
      },
    })
  }, [pathname, searchParams, posthogClient])

  return null
}

function PostHogIdentify() {
  const { userId, isSignedIn } = useAuth()
  const { user } = useUser()
  const posthogClient = usePostHog()
  const identified = useRef<string | null>(null)

  useEffect(() => {
    if (!posthogClient || !posthogInitialized || !isSignedIn || !userId) return
    const email = user?.primaryEmailAddress?.emailAddress
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
    const identityKey = `${userId}:${email ?? ''}:${name}`
    if (identified.current === identityKey) return
    identified.current = identityKey
    posthogClient.identify(userId, {
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
    })
  }, [posthogClient, isSignedIn, userId, user])

  return null
}

export function PostHogProvider({ children }: { children: React.ReactNode }) {
  ensurePostHog()

  useEffect(() => {
    ensurePostHog()
  }, [])

  useEffect(() => {
    if (!posthogKey) return
    return watchSupportWidgetGreeting()
  }, [])

  if (!posthogKey) {
    return <>{children}</>
  }

  return (
    <PHProvider client={posthog}>
      <Suspense fallback={null}>
        <PostHogPageView />
        <PostHogIdentify />
      </Suspense>
      {children}
    </PHProvider>
  )
}
