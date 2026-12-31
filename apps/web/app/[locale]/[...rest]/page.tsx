import { notFound } from "next/navigation";

/**
 * Catches addresses no other page has. Without it Next.js shows its own 404,
 * outside this locale's layout and in English.
 */
export default function UnknownPage() {
  notFound();
}
