import React, { Component, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./app.jsx";
import "./styles.css";

// ============================================================
// GLOBAL ERROR BOUNDARY
// ============================================================
class ApplicationErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
    this.handleReload = this.handleReload.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (import.meta.env.DEV) {
      console.error("Application rendering error:", error, errorInfo);
    }
  }

  handleReload() {
    window.location.reload();
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="page-container" role="alert">
          <section className="error-state">
            <h1>Something went wrong</h1>
            <p>The website encountered an unexpected error. Please reload the page and try again.</p>
            <button type="button" className="btn btn-primary" onClick={this.handleReload}>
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
// APPLICATION PROVIDER TREE
// ============================================================
function ApplicationProviders() {
  return (
    <BrowserRouter>
      <ApplicationErrorBoundary>
        <App />
      </ApplicationErrorBoundary>
    </BrowserRouter>
  );
}

// ============================================================
// STARTUP
// ============================================================
function startApplication() {
  try {
    const rootElement = document.getElementById("root");
    if (!rootElement) {
      throw new Error('Missing HTML root element: <div id="root"></div>. Check index.html.');
    }
    const reactRoot = createRoot(rootElement);
    reactRoot.render(
      <StrictMode>
        <ApplicationProviders />
      </StrictMode>
    );
    return reactRoot;
  } catch (error) {
    console.error("Customer Shopping Website startup failed:", error);
    return null;
  }
}

startApplication();
