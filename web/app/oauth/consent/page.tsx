import type { Metadata } from "next";
import { ConsentForm } from "./consent-form";

export const metadata: Metadata = {
  title: "Connect to Profectus",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ flow?: string | string[] }>;
}) {
  const { flow } = await searchParams;
  return <ConsentForm flow={typeof flow === "string" ? flow : ""} />;
}
