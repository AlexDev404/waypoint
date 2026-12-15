import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";
import { followSystemTheme } from "@/lib/theme";
import { Toaster } from "@/components/ui/sonner";
import { Options } from "./Options";

followSystemTheme();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Options />
    <Toaster position="bottom-center" />
  </StrictMode>,
);
