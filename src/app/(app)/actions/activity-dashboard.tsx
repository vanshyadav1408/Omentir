"use client";

import Link from "next/link";
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { runScheduledActionNowAction, stopLeadOutreachAction } from "@/app/actions";
import { userFacingError } from "@/app/toast";
import { useWorkspaceTimeZone } from "@/app/workspace-time-zone";
import { unwrapAction } from "@/lib/action-result";
import type { ScheduledAction } from "@/lib/server/scheduled-actions";
import { AgentIcon } from "../agents/[id]/agent-icon";
import { actionLabel, actionTime, queueRows, type QueueRow } from "../agents/[id]/schedule";
import styles from "../agents/[id]/agent.module.css";
import { ActionDetails, resultMessage } from "./action-details";

type QueueProps = {
  items: ScheduledAction[];
  serverNow: number;
  timezone?: string;
  setupHref: string;
  searchAt?: string;
  paused: boolean;
  invitesSent?: number;
};

export default function ActionsDashboard({
  items, serverNow, timezone, setupHref, searchAt, paused, invitesSent,
}: QueueProps) {
  const router = useRouter();
  const [isRefreshing, startRefresh] = useTransition();
  const workspaceTimeZone = useWorkspaceTimeZone();
  const timeZone = timezone || workspaceTimeZone;
  const [selectedId, setSelectedId] = useState("");
  const [group, setGroup] = useState("");
  const [byLead, setByLead] = useState(false);
  const [shown, setShown] = useState(10);
  const [showWaiting, setShowWaiting] = useState(10);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible" && !isRefreshing) {
        startRefresh(() => router.refresh());
      }
    };
    const interval = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [isRefreshing, router]);

  const groups = new Map<string, string>();
  for (const item of items) {
    if (item.groupId && item.group) groups.set(item.groupId, item.group);
  }
  const selected = items.find((item) => item.id === selectedId);
  if (selected) {
    const siblings = items.filter((item) => item.lead?.id === selected.lead?.id);
    return (
      <QueueDetails
        key={selected.id + selected.at}
        action={selected}
        siblings={siblings}
        timeZone={timeZone}
        onSelect={setSelectedId}
      />
    );
  }

  const { rows, held, waiting } = queueRows(
    group ? items.filter((item) => item.groupId === group) : items,
    group ? undefined : searchAt,
    byLead,
  );
  function row(item: QueueRow) {
    if (item.kind === "search") {
      return (
        <Link key="search" href={`${setupHref}&section=search`} className={styles.event}>
          <span className={styles.dotIcon}><AgentIcon name="search" /></span>
          <span>Search for leads</span>
          <time>{item.at === "running" ? "Searching now" : actionTime(item.at, timeZone, serverNow)}</time>
          <AgentIcon name="chevron" />
        </Link>
      );
    }
    return (
      <button key={item.id} type="button" className={styles.event} onClick={() => setSelectedId(item.id)}>
        <span className={styles.dotIcon}>
          <AgentIcon name={item.kind === "connection" ? "connect" : item.isReply ? "replies" : "message"} />
        </span>
        <span>{actionLabel(item)}{byLead && item.lead && <small> · Fit {item.lead.fitScore}</small>}</span>
        <time>{item.awaitingConnection ? "Waiting" : item.held ? "Paused" : actionTime(item.at, timeZone, serverNow)}</time>
        <AgentIcon name="chevron" />
      </button>
    );
  }

  return (
    <>
      <div className={styles.bar}>
        <h2>Next actions</h2>
        {(groups.size > 1 || group || rows.length > 10 || byLead) && (
          <div className={styles.filters}>
            {(groups.size > 1 || group) && (
              <select aria-label="Filter by lead group" value={group} onChange={(event) => {
                setGroup(event.target.value);
                setShown(10);
              }}>
                <option value="">All lead groups</option>
                {Array.from(groups, ([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            )}
            <select aria-label="Order actions" value={byLead ? "lead" : "time"} onChange={(event) => {
              setByLead(event.target.value === "lead");
              setShown(10);
            }}>
              <option value="time">By time</option>
              <option value="lead">By lead fit</option>
            </select>
          </div>
        )}
      </div>
      <div className={styles.events}>
        {rows.slice(0, shown).map(row)}
        {rows.length === 0 && <p className={styles.empty}>Nothing scheduled.</p>}
        {rows.length > shown && (
          <button className={styles.more} type="button" onClick={() => setShown(shown + 10)}>
            Show more actions ({rows.length - shown} left)
          </button>
        )}
      </div>
      {invitesSent !== undefined && (
        <div className={styles.queueTotals}>
          {!group && <div><span>Invites sent today</span><strong>{invitesSent}</strong></div>}
          {waiting.length ? (
            <details>
              <summary><span>Waiting for acceptance</span><strong>{waiting.length}</strong></summary>
              {waiting.slice(0, showWaiting).map(row)}
              {waiting.length > showWaiting && (
                <button type="button" className={styles.more} onClick={() => setShowWaiting(showWaiting + 10)}>Show more invites</button>
              )}
            </details>
          ) : !paused && <div><span>Waiting for acceptance</span><strong>0</strong></div>}
          {held.length > 0 && (
            <details>
              <summary><span>{paused ? "Paused actions" : "Paused invites"}</span><strong>{held.length}</strong></summary>
              {held.map(row)}
            </details>
          )}
        </div>
      )}
    </>
  );
}

function QueueDetails({ action, siblings, timeZone, onSelect }: {
  action: ScheduledAction;
  siblings: ScheduledAction[];
  timeZone: string;
  onSelect: (id: string) => void;
}) {
  const router = useRouter();
  const [confirm, setConfirm] = useState<"send" | "stop" | null>(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string }>();

  async function submit() {
    if (!action.lead || !confirm || pending) return;
    setPending(true);
    setFeedback(undefined);
    const formData = new FormData();
    try {
      if (confirm === "stop") {
        formData.set("leadId", action.lead.id);
        unwrapAction(await stopLeadOutreachAction(formData));
        onSelect("");
      } else {
        formData.set("enrollmentId", action.id);
        const { result } = unwrapAction(await runScheduledActionNowAction(formData));
        setFeedback(resultMessage(result, action.kind));
      }
      setConfirm(null);
      router.refresh();
    } catch (error) {
      const fallback = confirm === "stop" ? "Outreach could not be stopped." : "The action could not be sent.";
      setFeedback({ ok: false, text: userFacingError(error, fallback) });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className={styles.details}>
      <button type="button" className={styles.more} disabled={pending} onClick={() => onSelect("")}>
        <AgentIcon name="back" /> Actions
      </button>
      <ActionDetails
        bare
        action={action}
        siblings={siblings}
        onSelectSibling={(sibling) => onSelect(sibling.id)}
        timeZone={timeZone}
        pending={pending}
        confirming={confirm === "send"}
        confirmingStop={confirm === "stop"}
        feedback={feedback}
        onConfirm={() => setConfirm("send")}
        onCancel={() => setConfirm(null)}
        onRun={submit}
        onConfirmStop={() => setConfirm("stop")}
        onCancelStop={() => setConfirm(null)}
        onStop={submit}
        showTimeline
      />
    </div>
  );
}
