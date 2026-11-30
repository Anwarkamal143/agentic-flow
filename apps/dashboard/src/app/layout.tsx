import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense, type ReactNode } from 'react';
import { RestoreHoldNotice } from '@/components/restore';
import './globals.css';

export const metadata: Metadata = {
  title: 'Software Factory',
  description: 'The factory’s Jobs, live activity and Inbox',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen">
        <header className="border-b">
          <div className="mx-auto flex max-w-6xl items-center gap-6 px-4 py-3">
            <Link href="/" className="font-semibold">
              Software Factory
            </Link>
            <nav aria-label="Main" className="flex gap-4">
              <Link href="/" className="text-sm text-muted-foreground hover:text-foreground">
                Jobs
              </Link>
              <Link
                href="/projects"
                className="text-sm text-muted-foreground hover:text-foreground"
              >
                Projects
              </Link>
              <Link href="/inbox" className="text-sm text-muted-foreground hover:text-foreground">
                Inbox
              </Link>
              <Link
                href="/activity"
                className="text-sm text-muted-foreground hover:text-foreground"
              >
                Live activity
              </Link>
              <Link href="/account" className="text-sm text-muted-foreground hover:text-foreground">
                Account
              </Link>
              <Link href="/backups" className="text-sm text-muted-foreground hover:text-foreground">
                Backups
              </Link>
              <Link href="/setup" className="text-sm text-muted-foreground hover:text-foreground">
                Setup
              </Link>
            </nav>
            <span className="ml-auto text-xs text-muted-foreground">
              Decisions are made in the Inbox and setup in the wizard; everything else goes through
              the <code>factory</code> CLI.
            </span>
          </div>
        </header>
        <main className="mx-auto max-w-6xl px-4 py-6">
          <Suspense>
            <RestoreHoldNotice />
          </Suspense>
          {children}
        </main>
      </body>
    </html>
  );
}
