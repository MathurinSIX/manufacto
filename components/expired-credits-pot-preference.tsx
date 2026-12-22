"use client";

import { useState, useTransition } from "react";

import { saveExpiredCreditsPotPreference } from "@/app/account/actions";
import { Checkbox } from "@/components/ui/checkbox";

type ExpiredCreditsPotPreferenceProps = {
  userId: string;
  refuse: boolean;
};

export function ExpiredCreditsPotPreference({
  userId,
  refuse,
}: ExpiredCreditsPotPreferenceProps) {
  const [checked, setChecked] = useState(refuse);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleChange = (next: boolean) => {
    setChecked(next);
    setError(null);
    startTransition(async () => {
      const result = await saveExpiredCreditsPotPreference({
        userId,
        refuse: next,
      });
      if (result.error) {
        setChecked(!next);
        setError(result.error);
      }
    });
  };

  return (
    <div className="space-y-3">
      <label className="flex items-start gap-2 text-sm font-medium text-black/85">
        <Checkbox
          checked={checked}
          disabled={isPending}
          onCheckedChange={(value) => handleChange(value === true)}
          className="mt-0.5"
        />
        <span>Je refuse de mettre mes crédits expirés dans le pot commun.</span>
      </label>
      <p className="text-sm leading-relaxed text-black/65">
        <strong>Qu’est ce que le pot commun ?</strong> Ce sont des crédits
        suspendus, mis à disposition de personnes accompagnées par nos
        associations partenaires. Lorsque vos crédits expirent, ils vont par
        défaut dans cette réserve. Vous pouvez vous y opposer en cochant la case
        ci-dessus
      </p>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
