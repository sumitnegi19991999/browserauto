import "dotenv/config";
import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";
import { chromium } from "playwright";

class RetryManager {
  constructor(maxRetries = 3, baseDelay = 1000) {
    this.maxRetries = maxRetries;
    this.baseDelay = baseDelay;
  }

  async executeWithRetry(operation) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        console.log(`Attempt ${attempt} failed: ${error.message}`);
        if (attempt < this.maxRetries) {
          const delay = this.baseDelay * Math.pow(2, attempt - 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw lastError;
  }
}

class CircuitBreaker {
  constructor(threshold = 5, timeout = 60000) {
    this.threshold = threshold;
    this.timeout = timeout;
    this.failureCount = 0;
    this.lastFailureTime = null;
    this.state = "CLOSED";
  }

  async execute(operation) {
    if (this.state === "OPEN") {
      if (Date.now() - this.lastFailureTime < this.timeout) {
        throw new Error("Circuit breaker is OPEN");
      }
      this.state = "HALF_OPEN";
    }

    try {
      const result = await operation();
      this.reset();
      return result;
    } catch (error) {
      this.recordFailure();
      throw error;
    }
  }

  recordFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.threshold) {
      this.state = "OPEN";
    }
  }

  reset() {
    this.failureCount = 0;
    this.state = "CLOSED";
  }
}

class BrowserManager {
  constructor() {
    this.browser = null;
    this.activeContexts = new Set();
  }

  async initialize() {
    if (!this.browser) {
      this.browser = await chromium.launch({
        headless: process.env.NODE_ENV === "production",
        // FIX: chromiumSandbox should be false for development
        chromiumSandbox: process.env.NODE_ENV === "production",
        args: [
          "--disable-dev-shm-usage",
          "--disable-background-timer-throttling",
          "--no-first-run",
          "--disable-extensions",
          "--disable-features=TranslateUI",
        ],
      });
      console.log("Browser initialized successfully");
    }
    return this.browser;
  }

  async createIsolatedContext(options = {}) {
    await this.initialize();
    const context = await this.browser.newContext({
      viewport: { width: 1280, height: 720 },
      bypassCSP: false,
      acceptDownloads: false,
      ...options,
    });

    this.activeContexts.add(context);

    context.on("close", () => {
      this.activeContexts.delete(context);
    });

    return context;
  }

  async cleanup() {
    console.log("Cleaning up browser resources...");
    await Promise.all(
      Array.from(this.activeContexts).map((context) =>
        context.close().catch(console.error)
      )
    );

    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

class SelectorStrategy {
  static async findElement(page, description) {
    // FIX: Simplified selector strategy that works with Playwright
    const strategies = [
      // Try exact text match first
      async () => page.getByText(description, { exact: true }),
      // Try partial text match
      async () => page.getByText(description),
      // Try as label
      async () => page.getByLabel(description),
      // Try as placeholder
      async () => page.getByPlaceholder(description),
      // Try button with text
      async () => page.getByRole("button", { name: description }),
      // Try link with text
      async () => page.getByRole("link", { name: description }),
      // Try textbox with label
      async () => page.getByRole("textbox", { name: description }),
      // Try as test id
      async () =>
        page.getByTestId(description.toLowerCase().replace(/\s+/g, "-")),
    ];

    for (const strategy of strategies) {
      try {
        const element = await strategy();
        // Check if element exists
        const count = await element.count();
        if (count > 0) {
          return element.first();
        }
      } catch (error) {
        // Continue to next strategy
        continue;
      }
    }

    throw new Error(`Could not find element matching: ${description}`);
  }
}

class AutomationErrorRecovery {
  constructor(page, logger = console) {
    this.page = page;
    this.logger = logger;
    this.circuitBreaker = new CircuitBreaker(5, 60000);
  }

  async executeWithRecovery(operation, context = {}) {
    return await this.circuitBreaker.execute(async () => {
      const retryManager = new RetryManager(3, 1000);

      return await retryManager.executeWithRetry(async () => {
        try {
          return await operation();
        } catch (error) {
          const errorType = this.classifyError(error);
          await this.attemptRecovery(errorType, context);
          throw error;
        }
      });
    });
  }

  classifyError(error) {
    const errorMessage = error.message || "";
    if (errorMessage.includes("Timeout")) {
      return errorMessage.includes("element")
        ? "ELEMENT_TIMEOUT"
        : "PAGE_TIMEOUT";
    }
    if (errorMessage.includes("detached")) return "ELEMENT_DETACHED";
    if (errorMessage.includes("network")) return "NETWORK_ERROR";
    return "UNKNOWN_ERROR";
  }

  async attemptRecovery(errorType, context) {
    this.logger.log(`Attempting recovery for ${errorType}`);
    switch (errorType) {
      case "ELEMENT_TIMEOUT":
        if (context.selector) {
          await this.page
            .evaluate((selector) => {
              const element = document.querySelector(selector);
              if (element)
                element.scrollIntoView({ behavior: "smooth", block: "center" });
            }, context.selector)
            .catch(() => {});
        }
        break;

      case "PAGE_TIMEOUT":
        await this.page.reload({ waitUntil: "networkidle" }).catch(() => {});
        break;

      case "ELEMENT_DETACHED":
        await this.page.waitForLoadState("networkidle").catch(() => {});
        break;
    }
  }
}

// FIX: Global state management with proper initialization
const browserManager = new BrowserManager();
let currentContext = null;
let currentPage = null;

const initializePage = async () => {
  // FIX: Check if page already exists and is valid
  if (currentPage) {
    try {
      // Check if page is still connected
      await currentPage.url();
      return currentPage;
    } catch (error) {
      // Page is disconnected, create new one
      currentPage = null;
      currentContext = null;
    }
  }

  if (!currentContext) {
    currentContext = await browserManager.createIsolatedContext();
  }

  if (!currentPage) {
    currentPage = await currentContext.newPage();
    console.log("New page created");
  }

  return currentPage;
};

// Tool definitions with fixes
const takeScreenShot = tool({
  name: "take_screenshot",
  description: "Takes a screenshot of the current page with error handling",
  parameters: z.object({
    saveToFile: z
      .boolean()
      .nullable()
      .default(false)
      .describe("Save screenshot to file instead of returning base64"),
  }),
  async execute({ saveToFile = false }) {
    try {
      const page = await initializePage();

      if (saveToFile) {
        const filename = `screenshot-${Date.now()}.png`;
        await page.screenshot({
          path: filename,
          fullPage: false,
          timeout: 30000,
        });
        console.log(`Screenshot saved to ${filename}`);
        return `Screenshot saved to file: ${filename}`;
      } else {
        // Return a smaller screenshot to avoid context limit
        const screenshot = await page.screenshot({
          encoding: "base64",
          fullPage: false,
          timeout: 30000,
          quality: 50, // Reduce quality for smaller size
          type: "jpeg", // JPEG is smaller than PNG
        });
        console.log("Screenshot taken successfully (compressed)");
        // Truncate for context window - just return success message
        // The agent should rely on element detection rather than visual inspection
        return `Screenshot taken successfully. Page title: "${await page.title()}". URL: ${page.url()}`;
      }
    } catch (error) {
      console.error("Screenshot failed:", error);
      return `Failed to take screenshot: ${error.message}`;
    }
  },
});

const openBrowser = tool({
  name: "open_browser",
  description: "Initialize a new browser context with security hardening",
  parameters: z.object({}),
  async execute() {
    try {
      await browserManager.initialize();
      await initializePage(); // Also initialize the page
      return "Browser and page initialized successfully";
    } catch (error) {
      console.error("Browser initialization failed:", error);
      return `Failed to initialize browser: ${error.message}`;
    }
  },
});

const openURL = tool({
  name: "open_url",
  description:
    "Navigate to a URL with intelligent wait strategies and error recovery",
  parameters: z.object({
    url: z.string().describe("The URL to navigate to"),
    waitUntil: z
      .enum(["load", "domcontentloaded", "networkidle"])
      .nullable()
      .default("networkidle"),
  }),
  async execute({ url, waitUntil = "networkidle" }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          console.log(`Navigating to ${url}...`);
          await page.goto(url, {
            waitUntil,
            timeout: 60000,
          });

          const finalUrl = page.url();
          const title = await page.title();

          console.log(`Navigation successful: ${title}`);
          return `Successfully navigated to ${url}. Current page: "${title}" at ${finalUrl}`;
        },
        { url }
      );
    } catch (error) {
      console.error("Navigation failed:", error);
      return `Navigation failed: ${error.message}`;
    }
  },
});

const clickOnScreen = tool({
  name: "click_screen",
  description: "Clicks on screen coordinates with error handling and recovery",
  parameters: z.object({
    x: z.number().describe("x axis on the screen where we need to click"),
    y: z.number().describe("Y axis on the screen where we need to click"),
  }),
  async execute({ x, y }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          await page.mouse.click(x, y);
          console.log(`Clicked at (${x}, ${y})`);
          return `Successfully clicked at coordinates (${x}, ${y})`;
        },
        { x, y }
      );
    } catch (error) {
      console.error(`Click failed at (${x}, ${y}):`, error);
      return `Failed to click at (${x}, ${y}): ${error.message}`;
    }
  },
});

const clickElement = tool({
  name: "click_element",
  description:
    "Click an element using resilient selector strategy with actionability checks",
  parameters: z.object({
    selector: z
      .string()
      .describe(
        "CSS selector, test-id, or role-based selector for the element"
      ),
    description: z
      .string()
      .nullable()
      .default(null)
      .describe("Human-readable description of the element to find"),
    timeout: z.number().nullable().default(30000),
    force: z.boolean().nullable().default(false),
  }),

  async execute({ selector, description, timeout = 30000, force = false }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          let element;

          if (description) {
            try {
              console.log(`Looking for element by description: ${description}`);
              element = await SelectorStrategy.findElement(page, description);
            } catch (error) {
              console.log(`Falling back to selector: ${selector}`);
              element = page.locator(selector);
            }
          } else {
            element = page.locator(selector);
          }

          // Wait for element to be visible
          await element.waitFor({ state: "visible", timeout });

          // Try to click
          if (!force) {
            // Check if clickable first
            try {
              await element.click({ trial: true, timeout: 5000 });
            } catch (e) {
              console.log("Element not immediately clickable, forcing click");
              force = true;
            }
          }

          await element.click({ force, timeout: 5000 });

          console.log(`Successfully clicked: ${selector || description}`);
          return `Successfully clicked element: ${selector}${
            description ? ` (${description})` : ""
          }`;
        },
        { selector }
      );
    } catch (error) {
      console.error(`Failed to click ${selector}:`, error);
      return `Failed to click element ${selector}: ${error.message}. Element may be hidden, disabled, or not found.`;
    }
  },
});

const sendKeys = tool({
  name: "send_keys",
  description: "Type text with optional element focusing and validation",
  parameters: z.object({
    text: z.string().describe("The text to type"),
    selector: z
      .string()
      .nullable()
      .default(null)
      .describe("CSS selector to focus on before typing"),
  }),
  async execute({ text, selector }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          if (selector) {
            const element = page.locator(selector);
            await element.waitFor({ state: "visible", timeout: 30000 });
            await element.click();
            console.log(`Focused on ${selector}`);
          }

          await page.keyboard.type(text, { delay: 50 }); // Add slight delay for stability
          console.log(
            `Typed text: ${
              text.length > 50 ? text.substring(0, 50) + "..." : text
            }`
          );
          return `Successfully typed: ${
            text.length > 50 ? text.substring(0, 50) + "..." : text
          }`;
        },
        { selector }
      );
    } catch (error) {
      console.error("Failed to type text:", error);
      return `Failed to type text: ${error.message}`;
    }
  },
});

const fillInput = tool({
  name: "fill_input",
  description: "Fill text input with automatic clearing and validation",
  parameters: z.object({
    selector: z.string().describe("CSS selector for the input element"),
    value: z.string().describe("The value to fill"),
    clearFirst: z.boolean().nullable().default(true),
    validateInput: z.boolean().nullable().default(true),
  }),

  async execute({ selector, value, clearFirst = true, validateInput = true }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          const element = page.locator(selector);

          await element.waitFor({ state: "visible", timeout: 30000 });

          // Use fill which automatically clears
          await element.fill(value);
          console.log(`Filled ${selector} with value`);

          if (validateInput) {
            await new Promise((resolve) => setTimeout(resolve, 100)); // Small delay for value to settle
            const actualValue = await element.inputValue();
            if (actualValue !== value) {
              console.warn(
                `Validation warning: expected "${value}", got "${actualValue}"`
              );
              // Don't throw, just warn
            }
          }

          return `Successfully filled ${selector} with: ${
            value.length > 50 ? "[LONG TEXT]" : value
          }`;
        },
        { selector }
      );
    } catch (error) {
      console.error(`Failed to fill ${selector}:`, error);
      return `Failed to fill ${selector}: ${error.message}. Element may be disabled, readonly, or not an input field.`;
    }
  },
});

const scrollToElement = tool({
  name: "scroll_to_element",
  description:
    "Scroll element into view using Playwright's built-in method with smooth scrolling",
  parameters: z.object({
    selector: z.string().describe("CSS selector for the element to scroll to"),
    position: z.enum(["top", "center", "bottom"]).nullable().default("center"),
  }),

  async execute({ selector, position = "center" }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          const element = page.locator(selector);
          await element.scrollIntoViewIfNeeded();

          console.log(`Scrolled to ${selector}`);
          return `Successfully scrolled to element: ${selector}`;
        },
        { selector }
      );
    } catch (error) {
      console.error(`Failed to scroll to ${selector}:`, error);
      return `Failed to scroll to ${selector}: ${error.message}`;
    }
  },
});

const doubleClick = tool({
  name: "double_click",
  description:
    "Double-click an element with proper timing and actionability checks",
  parameters: z.object({
    selector: z
      .string()
      .describe("CSS selector for the element to double-click"),
    delay: z
      .number()
      .nullable()
      .default(100)
      .describe("Delay between clicks in milliseconds"),
  }),

  async execute({ selector, delay = 100 }) {
    try {
      const page = await initializePage();
      const errorRecovery = new AutomationErrorRecovery(page);

      return await errorRecovery.executeWithRecovery(
        async () => {
          const element = page.locator(selector);
          await element.waitFor({ state: "visible", timeout: 30000 });
          await element.dblclick({ delay });
          console.log(`Double-clicked ${selector}`);
          return `Successfully double-clicked: ${selector}`;
        },
        { selector }
      );
    } catch (error) {
      console.error(`Failed to double-click ${selector}:`, error);
      return `Failed to double-click ${selector}: ${error.message}`;
    }
  },
});

const waitForElement = tool({
  name: "wait_for_element",
  description: "Wait for an element to appear or reach a specific state",
  parameters: z.object({
    selector: z.string().describe("CSS selector for the element to wait for"),
    state: z
      .enum(["visible", "hidden", "attached", "detached"])
      .nullable()
      .default("visible"),
    timeout: z.number().nullable().default(30000),
  }),

  async execute({ selector, state = "visible", timeout = 30000 }) {
    try {
      const page = await initializePage();
      const element = page.locator(selector);
      await element.waitFor({ state, timeout });
      console.log(`Element ${selector} is now ${state}`);
      return `Element ${selector} is now ${state}`;
    } catch (error) {
      console.error(`Timeout waiting for ${selector}:`, error);
      return `Timeout waiting for element ${selector} to be ${state}: ${error.message}`;
    }
  },
});

// Add a new tool to get page information without screenshots
const getPageInfo = tool({
  name: "get_page_info",
  description:
    "Get information about the current page including title, URL, and visible text",
  parameters: z.object({}),
  async execute() {
    try {
      const page = await initializePage();
      const title = await page.title();
      const url = page.url();

      // Get visible text on page (first 500 chars)
      const bodyText = await page.evaluate(() => {
        const text = document.body.innerText || "";
        return text.substring(0, 500);
      });

      // Check for common form elements
      const forms = await page.evaluate(() => {
        const forms = document.querySelectorAll("form");
        return Array.from(forms).map((form) => ({
          id: form.id,
          className: form.className,
          action: form.action,
          inputs: Array.from(form.querySelectorAll("input")).map((input) => ({
            type: input.type,
            name: input.name,
            id: input.id,
            placeholder: input.placeholder,
          })),
        }));
      });

      return `Page Info:
Title: ${title}
URL: ${url}
Forms found: ${forms.length}
${
  forms.length > 0
    ? `Form details: ${JSON.stringify(forms, null, 2)}`
    : "No forms found"
}
Visible text preview: ${bodyText}`;
    } catch (error) {
      return `Failed to get page info: ${error.message}`;
    }
  },
});

const websiteAutomationAgent = new Agent({
  name: "Enhanced Website Automation Agent",
  model: "gpt-4o-mini",
  tools: [
    getPageInfo,
    takeScreenShot,
    openBrowser,
    openURL,
    clickOnScreen,
    clickElement,
    sendKeys,
    fillInput,
    scrollToElement,
    doubleClick,
    waitForElement,
  ],
  instructions: `You are an advanced website automation agent with comprehensive error handling and recovery capabilities.

Core Capabilities:
- Browser automation with intelligent error recovery
- Multiple selector strategies (role-based, text-based, CSS)
- Robust element interaction with actionability checks
- Smart waiting and timeout management
- Page information analysis without screenshots

Best Practices:
1. Always initialize the browser first using openBrowser
2. Use getPageInfo instead of screenshots to understand page structure (avoids context limit)
3. Only use screenshots when absolutely necessary (and use saveToFile option)
4. Use clickElement instead of clickOnScreen when possible for better reliability
5. Use fillInput for form fields instead of sendKeys for better validation
6. Wait for elements to be actionable before interacting
7. Provide clear feedback about success/failure states
8. Use scrollToElement if elements are not visible
9. Prefer role-based or text-based selectors when available

Important Notes:
- If you can't find a specific form ID, look for any form on the page
- Try multiple selector strategies: by text, by placeholder, by label
- If an element doesn't exist with one selector, try alternatives

Error Handling:
- All tools include comprehensive error handling and recovery
- Automatic retries with exponential backoff
- Circuit breaker pattern for repeated failures
- Graceful degradation when operations fail

Security:
- Sandboxed browser execution (in production)
- No credential logging
- Safe navigation practices

Step-by-step approach:
1. First, always call openBrowser to initialize the browser
2. Navigate to the URL using openURL
3. Use getPageInfo to understand the page structure (not screenshots)
4. Look for forms, inputs, and buttons using various selectors
5. Interact with elements as needed
6. Verify actions succeeded using getPageInfo`,
});

// Graceful shutdown handlers
process.on("SIGINT", async () => {
  console.log("\nShutting down gracefully...");
  await browserManager.cleanup();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("\nReceived SIGTERM, shutting down gracefully...");
  await browserManager.cleanup();
  process.exit(0);
});

// Main automation function
async function runAutomation() {
  try {
    console.log("Starting automation...");

    // Let's try a simpler test first
    const result = await run(
      websiteAutomationAgent,
      //   `
      //  Initialize the browser
      //  Go to ﻿ui.chaicode.com
      //  navigate to the login
      //  find the login form, fill email with test@example.com and password with “0987654321”
      //  Click the submit button

      //  `
      `go to https://youtube.com
       search for piyush garg llm in search bar and press enter key 
       play the video how llms works
`
    );

    console.log("Automation completed:", result.finalOutput);
    return result;
  } catch (error) {
    console.error("Automation failed:", error.message);
    throw error;
  } finally {
    console.log("Cleaning up...");
    await browserManager.cleanup();
  }
}

// FIX: Proper ESM execution check
// Export for module usage
export { runAutomation, websiteAutomationAgent, browserManager };

// Run if executed directly
// For ESM: node --experimental-modules your-file.mjs
// Or ensure package.json has "type": "module"
if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"))
) {
  runAutomation().catch(console.error);
}
