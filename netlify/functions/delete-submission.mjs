import { getStore } from "@netlify/blobs";
import { updateIndex } from "./lib/submissions-index.mjs";

export default async (req, context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    const body = await req.json();

    if (body.password !== process.env.ADMIN_PASSWORD) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
    }

    const { submissionId } = body;
    if (!submissionId) {
      return new Response(JSON.stringify({ error: "Missing submissionId" }), { status: 400 });
    }

    const store = getStore("submissions");

    // Delete the record
    await store.delete(submissionId);

    // Update index (CAS subtract from the latest index, so concurrent
    // adds survive this delete)
    await updateIndex(store, (latest) => latest.filter(id => id !== submissionId));
    await getStore("public-deals-cache").delete("latest-deduped-v6").catch(() => {});

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  } catch (err) {
    console.error("delete-submission error:", err);
    return new Response(JSON.stringify({ error: err.message }), { status: 500 });
  }
};

export const config = {
  path: "/api/delete-submission",
};
