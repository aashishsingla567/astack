import http from "node:http";
const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic UI verification fixture</title><style>
:root{color-scheme:dark;background:#0e121b;color:#f7f9ff;font:20px system-ui}
main{width:min(88%,25rem);margin:8vh auto}
h1{font-size:1.6rem;letter-spacing:-.035em}
label{display:block;margin:1rem 0 .4rem;color:#b9c3d5}
input,button{box-sizing:border-box;width:100%;font:inherit;border:1px solid #3b465b;border-radius:.4rem;padding:.6rem .8rem;background:#192130}
button{margin-top:1.2rem;font-weight:600;background:#99c1ff;color:#101827;cursor:pointer}
output{display:block;margin:1.3rem 0;color:#eef4ff}
a{color:#99c1ff}
</style><main><h1>Synthetic account form</h1><form><label for="name">Account name</label><input id="name" name="name" required><label for="amount">Amount</label><input id="amount" name="amount" type="number" value="42"><button>Save account</button></form><output aria-live="polite"></output><a href="/receipt" target="_blank" rel="noopener">Open receipt</a></main><script>document.querySelector('form').addEventListener('submit',async event=>{event.preventDefault();const name=document.querySelector('#name').value;const amount=Number(document.querySelector('#amount').value);const response=await fetch('/save',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name,amount})});const body=await response.json();document.querySelector('output').textContent='Saved '+body.name+' amount '+body.amount;localStorage.setItem('saved',JSON.stringify(body));});</script></html>`;
const server = http.createServer(async (req, res) => {
  res.setHeader("x-ui-verify-run", process.env.UI_VERIFY_RUN_ID ?? "standalone");
  if (req.url === "/save") {
    let data = "";
    for await (const chunk of req) data += chunk;
    const payload = JSON.parse(data);
    if (process.env.BROKEN_PAYLOAD === "1") payload.amount = 40;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(payload));
    return;
  }
  if (req.url === "/receipt") {
    res.setHeader("content-type", "text/html");
    res.end(
      '<!doctype html><html lang="en"><meta name="color-scheme" content="dark"><title>Receipt</title><main><h1>Receipt preview</h1><p>Synthetic data only.</p></main></html>',
    );
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(page);
});
server.listen(Number(process.argv[2] ?? process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
