import { TextAreaField } from "@/app/ui/text-field";
import { MAX_WRITING_INSTRUCTIONS_CHARS } from "@/lib/agent-setup-defaults";
import type { WritingRules } from "@/lib/server/types";

type Fields = WritingRules & { requireNote?: boolean };

export function StepWritingFields({
  title,
  note,
  value,
  onChange,
}: {
  title: string;
  note?: boolean;
  value: Fields;
  onChange: (patch: Fields) => void;
}) {
  const examples = value.exampleMessages ?? [];
  const configured = value.writingInstructions?.trim() || examples.some((item) => item.trim()) ||
    value.bannedPhrases?.some((item) => item.trim()) || value.requireClosingQuestion || value.requireNote;
  return (
    <details className="border-t border-zinc-200">
      <summary className="cursor-pointer py-4 text-sm font-semibold text-zinc-950">
        {title}
        {configured ? <span className="ml-2 text-xs font-medium text-zinc-600">Custom</span> : null}
      </summary>
      <div className="flex flex-col gap-4 pb-5">
        <TextAreaField
          label="Writing instructions"
          value={value.writingInstructions ?? ""}
          maxLength={MAX_WRITING_INSTRUCTIONS_CHARS}
          onChange={(event) => onChange({ writingInstructions: event.target.value })}
          placeholder={note ? "Introduce yourself and ask about their latest post." : undefined}
        />
        {examples.map((example, index) => (
          <div key={index}>
            <TextAreaField
              label={`Example message ${index + 1}`}
              value={example}
              maxLength={1000}
              onChange={(event) => onChange({
                exampleMessages: examples.map((text, i) => i === index ? event.target.value : text),
              })}
            />
            <button
              type="button"
              className="mt-1 text-xs font-medium text-zinc-600 hover:underline"
              onClick={() => onChange({ exampleMessages: examples.filter((_, i) => i !== index) })}
            >
              Remove example
            </button>
          </div>
        ))}
        {examples.length < 5 ? (
          <button
            type="button"
            className="self-start text-sm font-semibold text-zinc-900 hover:underline"
            onClick={() => onChange({ exampleMessages: [...examples, ""] })}
          >
            + Add example message
          </button>
        ) : null}
        <TextAreaField
          label="Banned phrases (one per line)"
          rows={2}
          value={value.bannedPhrases?.join("\n") ?? ""}
          placeholder="Happy to connect"
          onChange={(event) => onChange({ bannedPhrases: event.target.value.split("\n") })}
        />
        <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
          <input
            type="checkbox"
            className="size-4 accent-[#e85e6b]"
            checked={Boolean(value.requireClosingQuestion)}
            onChange={(event) => onChange({ requireClosingQuestion: event.target.checked })}
          />
          End with a question
        </label>
        {note ? (
          <label className="flex items-center gap-2 text-sm font-medium text-zinc-900">
            <input
              type="checkbox"
              className="size-4 accent-[#e85e6b]"
              checked={Boolean(value.requireNote)}
              onChange={(event) => onChange({ requireNote: event.target.checked })}
            />
            Hold the invite if it can’t include a note
          </label>
        ) : null}
      </div>
    </details>
  );
}
