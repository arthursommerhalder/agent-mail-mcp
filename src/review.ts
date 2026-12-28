import { createInterface } from "node:readline/promises";
import { z } from "zod";

async function review() {
  const id = z.uuid().parse(process.argv[2]);
  const port = z.coerce
    .number()
    .int()
    .positive()
    .max(65535)
    .parse(process.env.MAIL_PORT ?? 8787);
  const key = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(process.env.HUMAN_TOKEN);
  async function post(path: string, digest?: string) {
    const res = await fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      body: JSON.stringify({ id, digest }),
    });
    if (!res.ok) throw Error();
    return await res.json();
  }
  const view = await post("/review");
  console.log(JSON.stringify(view, null, 2));
  if (view.state !== "pending") return;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question("Type SEND " + id + " to submit once: ");
    if (answer === "SEND " + id)
      console.log(await post("/approve", view.digest));
  } finally {
    rl.close();
  }
}
review().catch(() => {
  console.error("Review failed. Check status before taking further action.");
  process.exitCode = 1;
});
