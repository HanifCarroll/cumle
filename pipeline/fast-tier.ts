// Pi extension: request OpenAI's priority ("fast") service tier on every provider request.
export default function (pi: any) {
  pi.on("before_provider_request", (event: any) => {
    const p = event.payload;
    if (p && typeof p === "object" && !Array.isArray(p)) return { ...p, service_tier: "priority" };
  });
}
