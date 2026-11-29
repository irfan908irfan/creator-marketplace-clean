// ============================================================
// CUSTOMER SHOPPING WEBSITE
// FILE: src/main.jsx
//
// PURPOSE:
// Main entry point of the React application.
//
// RESPONSIBILITIES:
// 1. Initialize React application.
// 2. Validate the HTML root element.
// 3. Configure React Query.
// 4. Configure React Router.
// 5. Load global CSS.
// 6. Configure global notifications.
// 7. Handle React rendering errors.
// 8. Handle application startup failures.
// 9. Keep provider initialization centralized.
//
// IMPORTANT:
// BrowserRouter and QueryClientProvider are initialized here.
// Do not initialize them again inside App.jsx.
// ============================================================

// ============================================================
// 1. CORE REACT IMPORTS
// ============================================================
import React, { Component, StrictMode } from "react";
import { createRoot } from "react-dom/client";

// ============================================================
// 2. ROUTER IMPORTS
// ============================================================
import { BrowserRouter } from "react-router-dom";

// ============================================================
// 3. REACT QUERY IMPORTS
// ============================================================
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ============================================================
// 4. GLOBAL NOTIFICATION IMPORTS
// ============================================================
import { Toaster } from "react-hot-toast";

// ============================================================
// 5. APPLICATION IMPORTS
// ============================================================
import App from "./App.jsx";
import "./styles.css";

// ============================================================
// 6. APPLICATION CONFIGURATION
// ============================================================
const APP_CONFIG = Object.freeze({
  query: {
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
    retryLimit: 2,
    retryDelayBase: 1000,
    retryDelayMax: 3000,
  },
  notifications: {
    position: "top-right",
    duration: 3500,
  },
  rootElementId: "root",
});

// ============================================================
// 7. SAFE ERROR INFORMATION
// ============================================================
function getSafeErrorMessage(error) {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error.trim()) {
    return error;
  }
  return "An unexpected application error occurred.";
}

function getHttpStatusCode(error) {
  return (
    error?.response?.status ??
    error?.status ??
    error?.cause?.status ??
    null
  );
}

// ============================================================
// 8. CENTRALIZED REACT QUERY RETRY POLICY
// ============================================================
function shouldRetryQuery(failureCount, error) {
  const statusCode = getHttpStatusCode(error);

  // Authentication failure:
  // Do not repeatedly retry invalid or expired credentials.
  if (statusCode === 401 || statusCode === 403) {
    return false;
  }

  // Missing resource:
  if (statusCode === 404) {
    return false;
  }

  // Invalid request:
  if (statusCode === 400 || statusCode === 422) {
    return false;
  }

  // Other client errors:
  if (
    typeof statusCode === "number" &&
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 429
  ) {
    return false;
  }

  // Rate limiting:
  // Allow only one retry.
  if (statusCode === 429) {
    return failureCount < 1;
  }

  // Network errors and server errors:
  return failureCount < APP_CONFIG.query.retryLimit;
}

// ============================================================
// 9. CENTRALIZED RETRY DELAY
// ============================================================
function getQueryRetryDelay(attemptIndex) {
  const delay = APP_CONFIG.query.retryDelayBase * Math.pow(2, attemptIndex);
  return Math.min(delay, APP_CONFIG.query.retryDelayMax);
}

// ============================================================
// 10. REACT QUERY CLIENT
// ============================================================
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // How long cached data remains fresh.
      staleTime: APP_CONFIG.query.staleTime,
      // How long inactive cache entries are retained.
      gcTime: APP_CONFIG.query.gcTime,
      // Centralized retry handling.
      retry: shouldRetryQuery,
      // Progressive retry delay.
      retryDelay: getQueryRetryDelay,
      // Refresh stale data when browser becomes active.
      refetchOnWindowFocus: true,
      // Refresh stale data after network reconnection.
      refetchOnReconnect: true,
      // Respect normal online/offline behavior.
      networkMode: "online",
      // Components handle their own visible error states.
      throwOnError: false,
    },
    mutations: {
      // Never automatically repeat checkout or payment mutations.
      // This avoids accidental duplicate order submissions.
      retry: false,
      networkMode: "online",
      throwOnError: false,
    },
  },
});

// ============================================================
// 11. GLOBAL ERROR BOUNDARY
// ============================================================
class ApplicationErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
    this.handleReload = this.handleReload.bind(this);
  }

  // React calls this when a child component throws
  // during rendering, lifecycle methods, or constructors.
  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  // Log the rendering error for development diagnostics.
  componentDidCatch(error, errorInfo) {
    if (import.meta.env.DEV) {
      console.error("Application rendering error:", error, errorInfo);
    }
  }

  // Reload the application after a fatal rendering error.
  handleReload() {
    window.location.reload();
  }

  render() {
    if (this.state.hasError) {
      return (
        <main
          id="main-content"
          className="page-container"
          role="alert"
          aria-live="assertive"
        >
          <section className="error-state">
            <h1>Something went wrong</h1>
            <p>
              The website encountered an unexpected error. Please reload the page
              and try again.
            </p>
            {import.meta.env.DEV && (
              <details>
                <summary>Development error details</summary>
                <pre>{getSafeErrorMessage(this.state.error)}</pre>
              </details>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={this.handleReload}
            >
              Reload Website
            </button>
          </section>
        </main>
      );
    }

    return this.props.children;
  }
}

// ============================================================
// 12. STARTUP FAILURE FALLBACK
// ============================================================
function createReloadButton() {
  const reloadButton = document.createElement("button");
  reloadButton.type = "button";
  reloadButton.className = "btn btn-primary";
  reloadButton.textContent = "Reload Website";
  reloadButton.addEventListener("click", () => {
    window.location.reload();
  });
  return reloadButton;
}

function showStartupFailure(message) {
  const existingRoot = document.getElementById(APP_CONFIG.rootElementId);

  // If the root exists, show the error inside it.
  if (existingRoot) {
    existingRoot.replaceChildren();

    const errorContainer = document.createElement("main");
    errorContainer.setAttribute("role", "alert");
    errorContainer.setAttribute("aria-live", "assertive");

    const heading = document.createElement("h1");
    heading.textContent = "Website could not start";

    const description = document.createElement("p");
    description.textContent = message;

    errorContainer.append(heading, description, createReloadButton());
    existingRoot.append(errorContainer);
    return;
  }

  // If the root is missing, create a minimal safe fallback.
  const fallback = document.createElement("main");
  fallback.setAttribute("role", "alert");
  fallback.setAttribute("aria-live", "assertive");

  const heading = document.createElement("h1");
  heading.textContent = "Website configuration error";

  const description = document.createElement("p");
  description.textContent =
    "The required React root element was not found in index.html.";

  fallback.append(heading, description, createReloadButton());
  document.body.append(fallback);
}

// ============================================================
// 13. ROOT ELEMENT VALIDATION
// ============================================================
function getRootElement() {
  const rootElement = document.getElementById(APP_CONFIG.rootElementId);
  if (!rootElement) {
    throw new Error(
      'Missing HTML root element: <div id="root"></div>. ' +
        "Check index.html."
    );
  }
  return rootElement;
}

// ============================================================
// 14. APPLICATION PROVIDER TREE
// ============================================================
function ApplicationProviders() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ApplicationErrorBoundary>
          <App />
        </ApplicationErrorBoundary>
        {/* Global notifications available outside the error boundary. */}
        <Toaster
          position={APP_CONFIG.notifications.position}
          toastOptions={{
            duration: APP_CONFIG.notifications.duration,
            success: {
              duration: 3000,
            },
            error: {
              duration: 4500,
            },
            loading: {
              duration: Infinity,
            },
          }}
        />
      </BrowserRouter>
    </QueryClientProvider>
  );
}

// ============================================================
// 15. APPLICATION STARTUP
// ============================================================
function startApplication() {
  try {
    const rootElement = getRootElement();
    const reactRoot = createRoot(rootElement);
    reactRoot.render(
      <StrictMode>
        <ApplicationProviders />
      </StrictMode>
    );
    return reactRoot;
  } catch (error) {
    console.error("Customer Shopping Website startup failed:", error);
    showStartupFailure(getSafeErrorMessage(error));
    return null;
  }
}

// ============================================================
// 16. START APPLICATION
// ============================================================
const applicationRoot = startApplication();

// ============================================================
// 17. DEVELOPMENT DIAGNOSTICS
// ============================================================
if (import.meta.env.DEV && applicationRoot) {
  console.info("Customer Shopping Website initialized successfully.");
}

// ============================================================
// END OF src/main.jsx
// ============================================================
