// Six fictional parcels for Merlion Parcel. A Parcel actor seeds itself from
// this table on first use; nothing here is real personal data. Seeds never
// carry a slot booking — capacity lives only in the DeliverySlot actors, and
// hard-coded dates would go stale — and never a phone number.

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
  },
  {
    tracking_number: "MP1002",
    postcode: "529776",
    first_name: "Wei",
    item: "box of documents",
    status: "processing",
    region: "west",
  },
  {
    tracking_number: "MP1003",
    postcode: "820145",
    first_name: "Siti",
    item: "medicine",
    status: "delayed",
    region: "central",
  },
  {
    tracking_number: "MP1004",
    postcode: "350089",
    first_name: "Raj",
    item: "pair of headphones",
    status: "out_for_delivery",
    region: "east",
  },
  {
    tracking_number: "MP1005",
    postcode: "640771",
    first_name: "Aisha",
    item: "birthday gift",
    status: "delivered",
    region: "west",
  },
  {
    tracking_number: "MP1006",
    postcode: "320110",
    first_name: "Daniel",
    item: "keyboard",
    status: "in_transit",
    region: "central",
  },
];

export function findSeed(tracking: string): ParcelSeed | null {
  for (const seed of SEEDS) {
    if (seed.tracking_number === tracking) return seed;
  }
  return null;
}
