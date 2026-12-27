// One source for the company facts (spec 24): on chat the first reply comes
// from the intent step, before any edge to the FAQ step is judged, so the
// base instructions need the facts too — the live failure was "I don't have
// our opening hours to hand" because only the FAQ step's prompt held them.
// This file imports nothing: config.ts and workflow.ts both use it, and an
// import back into either of them would be circular.

export const COMPANY_FACTS = {
  hours: "8am to 8pm, Monday to Saturday",
  deliveryWindows: "9am to 1pm and 2pm to 6pm",
  noSundayDelivery: "there is no delivery on Sunday",
  rescheduleRule: "a parcel can be rescheduled any time until it goes out for delivery",
} as const;

// The facts as one sentence, for the prompts that state them all together.
export function companyFactsSentence(): string {
  return (
    `opening hours are ${COMPANY_FACTS.hours}; ` +
    `delivery windows are ${COMPANY_FACTS.deliveryWindows}; ` +
    `${COMPANY_FACTS.noSundayDelivery}; ${COMPANY_FACTS.rescheduleRule}`
  );
}
