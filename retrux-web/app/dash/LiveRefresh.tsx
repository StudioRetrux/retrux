"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Re-renders the dash (server component) every 2 s while "live" is on; scroll and this toggle survive the refresh. */
export function LiveRefresh() {
  const router = useRouter();
  const [on, setOn] = useState(true);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(id);
  }, [on, router]);
  return (
    <label style={{ cursor: "pointer", color: on ? "#7ab8ff" : "#7d8b9b" }}>
      <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} style={{ marginRight: 6 }} />
      live (2 s)
    </label>
  );
}
