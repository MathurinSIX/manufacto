"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import {
  addCommonPotCredits,
  getCommonPotDashboard,
  listUsersForCommonPot,
  reattributeCommonPotCredits,
} from "@/app/admin/actions";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const dateFormatter = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Paris",
});

type Dashboard = NonNullable<
  Awaited<ReturnType<typeof getCommonPotDashboard>>["dashboard"]
>;

type PotUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
};

function normalizeSearchValue(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function formatCredits(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded} crédit${Math.abs(rounded) !== 1 ? "s" : ""}`;
}

export function AdminCommonPotTab() {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [users, setUsers] = useState<PotUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reattributeOpen, setReattributeOpen] = useState(false);
  const [depositOpen, setDepositOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [depositAmount, setDepositAmount] = useState("");
  const [saving, setSaving] = useState(false);
  const [depositSaving, setDepositSaving] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [depositError, setDepositError] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [dashboardResult, usersResult] = await Promise.all([
      getCommonPotDashboard(),
      listUsersForCommonPot(),
    ]);
    if (dashboardResult.error || !dashboardResult.dashboard) {
      setError(dashboardResult.error ?? "Impossible de charger le pot commun.");
      setDashboard(null);
    } else {
      setDashboard(dashboardResult.dashboard);
    }
    if (!usersResult.error) {
      setUsers(usersResult.users);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const filteredUsers = useMemo(() => {
    const query = normalizeSearchValue(searchQuery);
    if (!query) return users.slice(0, 8);
    return users
      .filter((user) =>
        normalizeSearchValue(
          `${user.displayName} ${user.email} ${user.firstName} ${user.lastName}`,
        ).includes(query),
      )
      .slice(0, 8);
  }, [searchQuery, users]);

  const selectedUser = users.find((user) => user.id === selectedUserId) ?? null;
  const availableCredits = dashboard?.availableCredits ?? 0;

  const handleReattribute = async () => {
    if (!selectedUserId) {
      setDialogError("Sélectionnez un utilisateur.");
      return;
    }
    setSaving(true);
    setDialogError(null);
    const result = await reattributeCommonPotCredits({
      userId: selectedUserId,
      amount: Number(amount),
    });
    setSaving(false);
    if (result.error) {
      setDialogError(result.error);
      return;
    }
    setReattributeOpen(false);
    setSearchQuery("");
    setSelectedUserId(null);
    setAmount("");
    await loadDashboard();
  };

  const handleDeposit = async () => {
    setDepositSaving(true);
    setDepositError(null);
    const result = await addCommonPotCredits({
      amount: Number(depositAmount),
    });
    setDepositSaving(false);
    if (result.error) {
      setDepositError(result.error);
      return;
    }
    setDepositOpen(false);
    setDepositAmount("");
    await loadDashboard();
  };

  if (loading) {
    return <p className="text-sm text-black/60">Chargement du pot commun…</p>;
  }

  if (error || !dashboard) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold text-black/85">Pot commun</h2>
          <p className="mt-1 text-sm text-black/60">
            Crédits expirés non refusés et ajouts administrateur, disponibles
            pour une réattribution.
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setDepositError(null);
              setDepositOpen(true);
            }}
          >
            Ajouter des crédits
          </Button>
          <Button type="button" onClick={() => setReattributeOpen(true)}>
            Réattribuer des crédits
          </Button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-[14px] border border-black/10 p-4">
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Crédits récupérés
          </p>
          <p className="mt-2 text-2xl font-semibold">
            {formatCredits(dashboard.recoveredCredits)}
          </p>
        </div>
        <div className="rounded-[14px] border border-black/10 p-4">
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Ajouts admin
          </p>
          <p className="mt-2 text-2xl font-semibold">
            {formatCredits(dashboard.adminAddedCredits)}
          </p>
        </div>
        <div className="rounded-[14px] border border-black/10 p-4">
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-black/45">
            Crédits réattribués
          </p>
          <p className="mt-2 text-2xl font-semibold">
            {formatCredits(dashboard.redistributedCredits)}
          </p>
        </div>
        <div className="rounded-[14px] border border-green-200 bg-green-50 p-4">
          <p className="text-xs font-semibold uppercase tracking-[0.12em] text-green-800/70">
            Disponibles
          </p>
          <p className="mt-2 text-2xl font-semibold text-green-900">
            {formatCredits(dashboard.availableCredits)}
          </p>
        </div>
      </div>

      <section className="space-y-3">
        <h3 className="text-base font-semibold">Historique par utilisateur</h3>
        {dashboard.userHistory.length === 0 ? (
          <p className="text-sm text-black/60">Aucun crédit expiré pour le moment.</p>
        ) : (
          <div className="overflow-x-auto rounded-[14px] border border-black/10">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-[#f7f7f7] text-black/55">
                <tr>
                  <th className="px-4 py-3 font-semibold">Nom</th>
                  <th className="px-4 py-3 font-semibold">Prénom</th>
                  <th className="px-4 py-3 font-semibold">Crédits expirés</th>
                  <th className="px-4 py-3 font-semibold">Transférés au pot commun</th>
                </tr>
              </thead>
              <tbody>
                {dashboard.userHistory.map((row) => (
                  <tr key={row.userId} className="border-t border-black/10">
                    <td className="px-4 py-3">{row.lastName || "—"}</td>
                    <td className="px-4 py-3">{row.firstName || "—"}</td>
                    <td className="px-4 py-3">{formatCredits(row.expiredCredits)}</td>
                    <td className="px-4 py-3">
                      {formatCredits(row.transferredCredits)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h3 className="text-base font-semibold">Historique des ajouts</h3>
        {dashboard.adminDeposits.length === 0 ? (
          <p className="text-sm text-black/60">Aucun ajout administrateur pour le moment.</p>
        ) : (
          <div className="overflow-x-auto rounded-[14px] border border-black/10">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-[#f7f7f7] text-black/55">
                <tr>
                  <th className="px-4 py-3 font-semibold">Crédits ajoutés</th>
                  <th className="px-4 py-3 font-semibold">Ajouté par</th>
                  <th className="px-4 py-3 font-semibold">Date</th>
                </tr>
              </thead>
              <tbody>
                {dashboard.adminDeposits.map((row) => (
                  <tr key={row.id} className="border-t border-black/10">
                    <td className="px-4 py-3">{formatCredits(row.amount)}</td>
                    <td className="px-4 py-3">{row.createdByName}</td>
                    <td className="px-4 py-3">
                      {dateFormatter.format(new Date(row.createdAt))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h3 className="text-base font-semibold">Historique des redistributions</h3>
        {dashboard.redistributions.length === 0 ? (
          <p className="text-sm text-black/60">Aucune redistribution pour le moment.</p>
        ) : (
          <div className="overflow-x-auto rounded-[14px] border border-black/10">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-[#f7f7f7] text-black/55">
                <tr>
                  <th className="px-4 py-3 font-semibold">Bénéficiaire</th>
                  <th className="px-4 py-3 font-semibold">Crédits attribués</th>
                  <th className="px-4 py-3 font-semibold">Date</th>
                </tr>
              </thead>
              <tbody>
                {dashboard.redistributions.map((row) => (
                  <tr key={row.id} className="border-t border-black/10">
                    <td className="px-4 py-3">
                      {row.displayName}
                      {row.email ? (
                        <span className="mt-0.5 block text-xs text-black/50">
                          {row.email}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">{formatCredits(row.amount)}</td>
                    <td className="px-4 py-3">
                      {dateFormatter.format(new Date(row.createdAt))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog open={depositOpen} onOpenChange={setDepositOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Ajouter des crédits</DialogTitle>
            <DialogDescription>
              Ces crédits sont ajoutés au pot commun, indépendamment des
              expirations utilisateurs.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="pot-deposit-amount">Nombre de crédits</Label>
              <Input
                id="pot-deposit-amount"
                type="number"
                min="1"
                step="1"
                value={depositAmount}
                onChange={(event) => setDepositAmount(event.target.value)}
              />
            </div>
            {depositError ? (
              <p className="text-sm text-destructive">{depositError}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              onClick={() => void handleDeposit()}
              disabled={depositSaving}
            >
              {depositSaving ? "Ajout…" : "Valider"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={reattributeOpen} onOpenChange={setReattributeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Réattribuer des crédits</DialogTitle>
            <DialogDescription>
              Solde disponible : {formatCredits(availableCredits)}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="pot-user-search">Rechercher un utilisateur</Label>
              <Input
                id="pot-user-search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Nom, prénom ou e-mail"
              />
              <div className="max-h-48 overflow-y-auto rounded-md border border-black/10">
                {filteredUsers.map((user) => (
                  <button
                    key={user.id}
                    type="button"
                    onClick={() => setSelectedUserId(user.id)}
                    className={`flex w-full flex-col items-start px-3 py-2 text-left text-sm hover:bg-[#f7f7f7] ${
                      selectedUserId === user.id ? "bg-[#f2f2f2]" : ""
                    }`}
                  >
                    <span className="font-medium">{user.displayName}</span>
                    <span className="text-xs text-black/50">{user.email}</span>
                  </button>
                ))}
              </div>
              {selectedUser ? (
                <p className="text-sm text-black/65">
                  Bénéficiaire : {selectedUser.displayName}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <Label htmlFor="pot-credit-amount">Nombre de crédits</Label>
              <Input
                id="pot-credit-amount"
                type="number"
                min="1"
                max={availableCredits}
                step="1"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            </div>
            {dialogError ? (
              <p className="text-sm text-destructive">{dialogError}</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              onClick={() => void handleReattribute()}
              disabled={saving || availableCredits <= 0}
            >
              {saving ? "Attribution…" : "Valider"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
