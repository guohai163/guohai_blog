(() => {
    function addLineNumbers(code) {
        const lineCount = code.textContent.replace(/\n$/, "").split("\n").length;
        const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
        const textNodes = [];
        while (walker.nextNode()) {
            textNodes.push(walker.currentNode);
        }

        function marker(number) {
            const numberMarker = document.createElement("span");
            numberMarker.className = "code-line-number";
            numberMarker.dataset.line = number;
            numberMarker.setAttribute("aria-hidden", "true");
            return numberMarker;
        }

        // Keep the source text and multiline syntax tokens intact.
        let line = 1;
        code.prepend(marker(line));
        for (const textNode of textNodes) {
            let remainder = textNode;
            let newline = remainder.data.indexOf("\n");
            while (newline !== -1 && line < lineCount) {
                remainder = remainder.splitText(newline + 1);
                remainder.before(marker(++line));
                newline = remainder.data.indexOf("\n");
            }
        }
        return lineCount;
    }

    for (const code of document.querySelectorAll("pre > code")) {
        if (window.hljs && !code.childElementCount) {
            window.hljs.highlightElement(code);
        }

        const lineCount = addLineNumbers(code);
        const pre = code.parentElement;
        const block = document.createElement("div");
        block.className = "code-block is-wrapped";
        block.style.setProperty("--line-number-width", `${String(lineCount).length + 2}ch`);

        const toolbar = document.createElement("div");
        toolbar.className = "code-block-toolbar";
        const count = document.createElement("span");
        count.textContent = `${lineCount} 行`;
        const wrap = document.createElement("button");
        wrap.type = "button";
        wrap.textContent = "自动折行";
        wrap.setAttribute("aria-pressed", "true");
        wrap.addEventListener("click", () => {
            const wrapped = block.classList.toggle("is-wrapped");
            wrap.setAttribute("aria-pressed", String(wrapped));
        });

        toolbar.append(count, wrap);
        pre.before(block);
        block.append(toolbar, pre);
    }
})();
