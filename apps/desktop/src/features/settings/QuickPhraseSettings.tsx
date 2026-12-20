import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Input } from "../../components/ui";
import { useCardReorder } from "../../hooks/use-card-reorder";
import { reorderItem } from "../../lib/list-reorder";
import { saveQuickPhrases, useQuickPhrases, type QuickPhrase } from "../../lib/quick-phrases";
import { useAppStore } from "../../stores/app-store";
import { SettingsCard } from "./primitives";

export function QuickPhraseSettings() {
  const { t } = useTranslation();
  const phrases = useQuickPhrases();
  const [adding, setAdding] = useState(false);
  const showToast = useAppStore((state) => state.showToast);

  function persist(next: QuickPhrase[]) {
    try {
      saveQuickPhrases(next);
      return true;
    } catch {
      showToast(t("settings.quickPhraseSaveFailed"), { variant: "error" });
      return false;
    }
  }

  const reorder = useCardReorder(phrases, false, (id, target, placement) => {
    persist(reorderItem([...phrases], id, target, placement));
  });

  return (
    <SettingsCard
      title={t("settings.quickPhrases")}
      description={t("settings.quickPhrasesDesc")}
      action={
        <Button variant="secondary" disabled={adding} onClick={() => setAdding(true)}>
          {t("settings.quickPhraseAdd")}
        </Button>
      }
    >
      {adding && (
        <PhraseCard
          onCancel={() => setAdding(false)}
          onSave={(phrase) => {
            const saved = persist([phrase, ...phrases]);
            if (saved) setAdding(false);
            return saved;
          }}
        />
      )}
      {phrases.length > 0 && (
        <ul className="settings-quick-phrase-list">
          {phrases.map((phrase) => (
            <li
              key={phrase.id}
              ref={reorder.rowRef(phrase.id)}
              {...(phrases.length > 1 && reorder.rowEvents(phrase.id))}
              className={reorder.draggingId === phrase.id ? "is-dragging" : undefined}
              aria-label={phrase.title}
            >
              <PhraseCard
                phrase={phrase}
                onSave={(next) => persist(phrases.map((item) => item.id === phrase.id ? next : item))}
                onDelete={() => persist(phrases.filter((item) => item.id !== phrase.id))}
              />
            </li>
          ))}
        </ul>
      )}
    </SettingsCard>
  );
}

function PhraseCard({ phrase, onSave, onCancel, onDelete }: {
  phrase?: QuickPhrase;
  onSave: (next: QuickPhrase) => boolean;
  onCancel?: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Pick<QuickPhrase, "title" | "body"> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { title, body } = draft ?? phrase ?? { title: "", body: "" };
  const dirty = !phrase || title !== phrase.title || body !== phrase.body;

  function save() {
    if (onSave({ id: phrase?.id ?? crypto.randomUUID(), title: title.trim(), body })) {
      setDraft(null);
    }
  }

  return (
    <div className="settings-form-grid settings-quick-phrase">
      <label>
        <Input
          autoFocus={!phrase}
          value={title}
          readOnly={deleting}
          placeholder={t("settings.quickPhraseTitle")}
          aria-label={t("settings.quickPhraseTitle")}
          onChange={(event) => setDraft({ title: event.target.value, body })}
        />
      </label>
      <div className="settings-quick-phrase-actions">
        {deleting ? (
          <>
            <Button variant="secondary" onClick={() => setDeleting(false)}>{t("common.cancel")}</Button>
            <Button variant="secondary" onClick={onDelete}>{t("settings.quickPhraseDeleteConfirm")}</Button>
          </>
        ) : dirty ? (
          <>
            <Button variant="secondary" onClick={() => { setDraft(null); onCancel?.(); }}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" disabled={!title.trim() || !body.trim()} onClick={save}>
              {t("common.save")}
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={() => setDeleting(true)}>{t("settings.delete")}</Button>
        )}
      </div>
      <label className="settings-quick-phrase-body">
        <textarea
          className="field-textarea"
          rows={3}
          value={body}
          readOnly={deleting}
          placeholder={t("settings.quickPhraseBody")}
          aria-label={t("settings.quickPhraseBody")}
          onChange={(event) => setDraft({ title, body: event.target.value })}
        />
      </label>
    </div>
  );
}
