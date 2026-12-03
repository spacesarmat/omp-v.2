import fs from "fs";
const p = "apps/webos/src/modules/home-module.ts";
let s = fs.readFileSync(p, "utf8");
if (s.includes("omp-tabs")) { console.log("already wired"); process.exit(0); }

// 1) Track the current tab and render content per tab.
const oldOnSelect = `      const onSelect = (title: string) => {
        ctx.events.emit('nav:changed', { screen: title });
        if (toast) toast.show('Открывa: ' + title);
      };`;
