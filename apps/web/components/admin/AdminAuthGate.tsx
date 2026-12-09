"use client";

import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Sidebar } from "@/components/admin/Sidebar";
import { fetchSessionUser, type SessionUser } from "@/lib/auth";

type AdminAuthGateProps = {
  children: ReactNode;
};

export function AdminAuthGate({ children }: AdminAuthGateProps) {
  const pathname = usePathname();
  const router = useRouter();
  const isLogin = pathname === "/admin/login";
  const [mounted, setMounted] = useState(false);
  const [user, setUser] = useState<SessionUser | null>(null);

  useEffect(() => {
    setMounted(true);
    if (isLogin) {
      return;
    }
    let cancelled = false;
    void fetchSessionUser().then((current) => {
      if (cancelled) {
        return;
      }
      setUser(current);
      if (!current) {
        router.replace("/admin/login");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isLogin, router]);

  if (!mounted) {
    return <div className="min-h-screen bg-surface px-lg py-2xl">Checking session...</div>;
  }

  if (isLogin) {
    return <div className="min-h-screen bg-surface px-lg py-2xl">{children}</div>;
  }

  if (!user) {
    return <div className="min-h-screen bg-surface px-lg py-2xl">Checking session...</div>;
  }

  return (
    <div className="flex min-h-screen">
      <Sidebar />
      <main className="flex-1 px-lg py-2xl">
        <div className="mx-auto w-full max-w-content space-y-2xl">{children}</div>
      </main>
    </div>
  );
}
