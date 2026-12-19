import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'StrataBridge Control Plane',
  description: 'Zero-downtime core banking migration: traffic cutover, parity and shadow diffs',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
