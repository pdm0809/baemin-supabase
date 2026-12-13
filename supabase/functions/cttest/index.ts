import { serve } from "https://deno.land/std@0.208.0/http/server.ts";
serve((_req: Request) => {
  return new Response("<html><body><h1>test</h1></body></html>", {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
});
