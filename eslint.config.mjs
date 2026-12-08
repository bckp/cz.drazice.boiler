import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: [".homeybuild/**", "coverage/**", "shared/**", "scratch/**"] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["drivers/**/pair/*.js", "drivers/**/repair/*.js"],
    languageOptions: {
      globals: {
        Homey: "readonly",
        document: "readonly",
        setTimeout: "readonly",
      },
    },
  },
);
