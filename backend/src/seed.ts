// Six fictional parcels for Merlion Parcel. A Parcel actor seeds itself from
// this table on first use; nothing here is real personal data.

import type { Region } from "./slots.ts";

export type ParcelStatus =
  | "processing"
  | "in_transit"
  | "delayed"
  | "out_for_delivery"
  | "delivered";

export interface ParcelSeed {
  tracking_number: string; // MP1001-MP1006
  postcode: string; // 6 digits
  first_name: string;
  item: string;
  status: ParcelStatus;
  region: Region;
  phone: string | null; // E.164 with spaces allowed, or null for unrecognised callers
  slot_id: string | null; // currently booked slot, if any
}

export const PARCEL_STATUS_PHRASES: Record<ParcelStatus, string> = {
  processing: "still being prepared",
  in_transit: "currently in transit",
  delayed: "currently delayed",
  out_for_delivery: "out for delivery today",
  delivered: "already delivered",
};

export function statusPhrase(status: ParcelStatus): string {
  return PARCEL_STATUS_PHRASES[status] ?? "in an unknown state";
}

// Delivered and out-for-delivery parcels can no longer be rescheduled.
export function reschedulableStatus(status: ParcelStatus): boolean {
  return status !== "delivered" && status !== "out_for_delivery";
}

export const SEEDS: readonly ParcelSeed[] = [
  {
    tracking_number: "MP1001",
    postcode: "520123",
    first_name: "Mei",
    item: "laptop",
    status: "in_transit",
    region: "east",
    phone: "+65 9123 4501",
    slot_id: "2026-12-29_am_east",
  },
  {
    tracking_number: "MP1002",
    postcode: "529776",
    first_name: "Wei",
    item: "box of documents",
    status: "processing",
    region: "west",
    phone: "+65 9123 4502",
    slot_id: "2026-12-30_am_west",
  },
  {
    tracking_number: "MP1003",
    postcode: "820145",
    first_name: "Siti",
    item: "medicine",
    status: "delayed",
    region: "central",
    phone: "+65 9123 4503",
    slot_id: null,
  },
  {
    tracking_number: "MP1004",
    postcode: "350089",
    first_name: "Raj",
    item: "pair of headphones",
    status: "out_for_delivery",
    region: "east",
    phone: "+65 9123 4504",
    slot_id: null,
  },
  {
    tracking_number: "MP1005",
    postcode: "640771",
    first_name: "Aisha",
    item: "birthday gift",
    status: "delivered",
    region: "west",
    phone: "+65 9123 4505",
    slot_id: null,
  },
  {
    tracking_number: "MP1006",
    postcode: "320110",
    first_name: "Daniel",
    item: "keyboard",
    status: "in_transit",
    region: "central",
    phone: null, // calls from an unknown number: must verify by tracking + postcode
    slot_id: "2026-12-28_pm_central",
  },
];

export function findSeed(tracking: string): ParcelSeed | null {
  for (const seed of SEEDS) {
    if (seed.tracking_number === tracking) return seed;
  }
  return null;
}

export interface CallerIdentity {
  first_name: string;
  openTrackingNumber: string | null;
}

// Look up a caller by the digits of their phone number. Returns the matched
// recipient's first name plus their first open (not yet delivered) parcel.
export function lookupCaller(digits: string): CallerIdentity | null {
  if (digits === "") return null;
  const theirs: ParcelSeed[] = SEEDS.filter(
    (s) => s.phone !== null && s.phone.replace(/\D+/g, "") === digits,
  );
  if (theirs.length === 0) return null;
  const open = theirs.find((s) => s.status !== "delivered");
  return {
    first_name: theirs[0]!.first_name,
    openTrackingNumber: open ? open.tracking_number : null,
  };
}
