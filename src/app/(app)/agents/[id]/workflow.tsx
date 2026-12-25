"use client";

import { useState, type ReactNode } from "react";
import { LeadConversation } from "../../actions/action-details";
import { AgentIcon } from "./agent-icon";
import styles from "./agent.module.css";

export type WorkflowStep = {
  id: "search" | "connect" | "message" | "replies";
  label: string;
  count: string;
  panel: ReactNode;
};

export function Workflow({ steps, initial }: { steps: WorkflowStep[]; initial: WorkflowStep["id"] }) {
  const [selected, setSelected] = useState(initial);
  const current = steps.find((step) => step.id === selected) ?? steps[0];

  return (
    <div className={styles.workflow}>
      <div className={styles.pipeline} role="group" aria-label="Workflow steps">
        {steps.map((step) => (
          <button
            key={step.id}
            type="button"
            className={styles.node}
            aria-pressed={current.id === step.id}
            aria-controls="agent-step"
            onClick={() => setSelected(step.id)}
          >
            <span className={styles.tile}><AgentIcon name={step.id} /></span>
            <span><strong>{step.label}</strong><small>{step.count}</small></span>
          </button>
        ))}
      </div>
      <section className={styles.inspector} id="agent-step" aria-live="polite" aria-label={current.label}>
        {current.panel}
      </section>
    </div>
  );
}

export function ReplyRow({ leadId, timeZone, children }: { leadId: string; timeZone: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <li className={styles.reply}>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {children}
        <AgentIcon name="chevron" />
      </button>
      {expanded && <LeadConversation leadId={leadId} timeZone={timeZone} />}
    </li>
  );
}
