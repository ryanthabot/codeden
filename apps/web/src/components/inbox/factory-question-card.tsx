import type { InboxItem } from "@codeden/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useClient } from "@/lib/api";
import {
  groupFactoryQuestions,
  isFlaggedFactoryDecision,
  normalizeFactoryQuestion,
} from "@/lib/inbox";

export interface FactoryQuestionCardProps {
  items?: InboxItem[];
  group?: ReturnType<typeof groupFactoryQuestions>[number];
}

/** One card per normalized factory question: answer all repeats at once. */
export function FactoryQuestionCard({ items, group }: FactoryQuestionCardProps) {
  const client = useClient();
  const qc = useQueryClient();
  const resolvedGroup = group ?? (items?.length ? groupFactoryQuestions(items)[0] : null);
  const [reply, setReply] = useState("");
  const [openDecided, setOpenDecided] = useState(false);

  const answer = useMutation({
    mutationFn: async (answer: string) => {
      const target = resolvedGroup?.items ?? items ?? [];
      return client.answerInbox(target.map((i) => ({ id: i.id, answer })));
    },
    onSuccess: () => {
      toast.success("Answer sent");
      qc.invalidateQueries();
    },
  });

  if (!resolvedGroup) return null;
  const decided = resolvedGroup.items.filter((i) => !isFlaggedFactoryDecision(i));

  return (
    <div
      className="rounded-xl border border-border bg-card p-4"
      data-testid="factory-question-card"
    >
      <p className="text-[14px] font-medium">{resolvedGroup.question}</p>
      <p className="mt-1 text-[13px] text-muted-foreground">{resolvedGroup.recommendation}</p>
      {resolvedGroup.items.length > 1 && (
        <p className="mt-1 text-2xs text-muted-foreground">
          {resolvedGroup.repeatCount} projects/sessions
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {resolvedGroup.options.map((opt) => (
          <Button
            key={opt}
            size="sm"
            variant="outline"
            disabled={answer.isPending}
            onClick={() => answer.mutate(opt)}
          >
            {opt}
          </Button>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <Textarea
          value={reply}
          onChange={(e) => setReply(e.target.value)}
          placeholder="Reply…"
          className="min-h-16"
        />
        <Button
          size="sm"
          disabled={!reply.trim() || answer.isPending}
          onClick={() => {
            answer.mutate(reply.trim());
            setReply("");
          }}
        >
          Send
        </Button>
      </div>
      {decided.length > 0 && (
        <div className="mt-3">
          <button
            type="button"
            className="text-2xs text-muted-foreground"
            onClick={() => setOpenDecided((v) => !v)}
          >
            Already decided, nothing needed · {decided.length}
          </button>
          {openDecided && (
            <div className="mt-2 space-y-2">
              {decided.map((i) => (
                <div key={i.id} className="text-2xs text-muted-foreground">
                  {i.title}
                </div>
              ))}
              <Button
                size="sm"
                variant="ghost"
                disabled={answer.isPending}
                onClick={() => answer.mutate("noted")}
              >
                Clear all
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export { normalizeFactoryQuestion };
