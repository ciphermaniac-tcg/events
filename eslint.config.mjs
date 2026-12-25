import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import ts from '@typescript-eslint/eslint-plugin';
import solid from 'eslint-plugin-solid';
import prettier from 'eslint-plugin-prettier/recommended';
import globals from 'globals';

const root = fileURLToPath(new URL('.', import.meta.url));

const PRIVATE_FIELDS = {
  selector: "PropertyDefinition[kind='field'][key.type='PrivateIdentifier']",
  message:
    'Private class fields are disallowed for compatibility with older mobile browsers. Use underscored properties or closures instead.'
};
const NEXT_READ = "CallExpression[callee.property.name='get'][arguments.0.value='next']";
const NEXT_MESSAGE =
  'Read `next` only through safeNext (server) or ownPath (browser); a raw redirect target is an open redirect.';
/** Open-redirect guard (973c7fd6): a `next` read must go straight into safeNext or ownPath. */
const RAW_NEXT = [
  { selector: `:not(CallExpression) > ${NEXT_READ}`, message: NEXT_MESSAGE },
  { selector: `CallExpression:not([callee.name=/^(safeNext|ownPath)$/]) > ${NEXT_READ}`, message: NEXT_MESSAGE }
];

export default [
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      '.scratch/**',
      '.venv/**',
      'coverage/**',
      '.claude/**',
      'static/**',
      'archive/**',
      'dev/**',
      'tests/fixtures/**'
    ]
  },
  js.configs.recommended,
  ...ts.configs['flat/recommended'],
  solid.configs['flat/typescript'],
  prettier,
  { languageOptions: { globals: { ...globals.browser, ...globals.node } } },
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module'
    },
    rules: {
      'no-restricted-syntax': ['error', PRIVATE_FIELDS, ...RAW_NEXT],
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_'
        }
      ],
      'no-undef': 'off',
      'prefer-const': 'error',
      'no-var': 'error',
      'one-var': ['error', 'never'],
      'one-var-declaration-per-line': ['error', 'always'],
      'vars-on-top': 'error',
      eqeqeq: [
        'error',
        'always',
        {
          null: 'ignore'
        }
      ],
      yoda: ['error', 'never'],
      curly: ['error', 'all'],
      'consistent-return': 'error',
      'default-case': 'warn',
      'default-case-last': 'error',
      'default-param-last': 'error',
      'no-else-return': [
        'error',
        {
          allowElseIf: false
        }
      ],
      'guard-for-in': 'error',
      'no-trailing-spaces': 'error',
      'eol-last': 'error',
      'no-mixed-spaces-and-tabs': 'error',
      'no-tabs': 'error',
      'no-param-reassign': [
        'error',
        {
          props: true,
          ignorePropertyModificationsFor: ['element', 'el', 'node', 'state', 'r']
        }
      ],
      'prefer-rest-params': 'error',
      'array-callback-return': [
        'error',
        {
          allowImplicit: true
        }
      ],
      'no-empty-function': [
        'error',
        {
          allow: ['arrowFunctions']
        }
      ],
      'dot-notation': 'error',
      'prefer-object-spread': 'error',
      'no-useless-computed-key': 'error',
      'object-shorthand': ['error', 'always'],
      'prefer-destructuring': [
        'error',
        {
          array: false,
          object: true
        }
      ],
      'no-implicit-coercion': 'error',
      'no-unsafe-negation': 'error',
      'no-implicit-globals': 'error',
      radix: 'error',
      'prefer-promise-reject-errors': 'error',
      'no-return-await': 'error',
      'no-alert': 'error',
      'no-caller': 'error',
      'no-eval': 'error',
      'no-extend-native': 'error',
      'no-extra-bind': 'error',
      'no-extra-label': 'error',
      'no-implied-eval': 'error',
      'no-invalid-this': 'error',
      'no-iterator': 'error',
      'no-labels': 'error',
      'no-lone-blocks': 'error',
      'no-loop-func': 'error',
      'no-multi-spaces': 'error',
      'no-multi-str': 'error',
      'no-new': 'error',
      'no-new-func': 'error',
      'no-new-wrappers': 'error',
      'no-octal-escape': 'error',
      'no-proto': 'error',
      'no-redeclare': 'error',
      'no-return-assign': 'error',
      'no-script-url': 'error',
      'no-self-compare': 'error',
      'no-sequences': 'error',
      'no-throw-literal': 'error',
      'no-unmodified-loop-condition': 'error',
      'no-unused-expressions': [
        'error',
        {
          allowShortCircuit: true,
          allowTernary: true
        }
      ],
      'no-useless-call': 'error',
      'no-useless-concat': 'error',
      'no-useless-return': 'error',
      'no-with': 'error',
      'block-scoped-var': 'error',
      'no-floating-decimal': 'error',
      'no-div-regex': 'error',
      'wrap-iife': ['error', 'outside'],
      'prefer-regex-literals': 'error',
      'max-nested-callbacks': ['warn', 4],
      'max-lines': [
        'error',
        {
          max: 995,
          skipBlankLines: true,
          skipComments: true
        }
      ],
      'no-unneeded-ternary': 'error',
      'no-unreachable': 'error',
      'no-unreachable-loop': 'error',
      camelcase: [
        'error',
        {
          properties: 'always',
          ignoreDestructuring: false,
          ignoreImports: false
        }
      ],
      'new-cap': [
        'error',
        {
          newIsCap: true,
          capIsNew: false
        }
      ],
      'grouped-accessor-pairs': ['error', 'getBeforeSet'],
      'no-constructor-return': 'error',
      'operator-assignment': ['error', 'always'],
      'constructor-super': 'error',
      'no-class-assign': 'error',
      'no-const-assign': 'error',
      'no-dupe-class-members': 'error',
      'no-duplicate-imports': 'error',
      'no-new-symbol': 'error',
      'no-this-before-super': 'error',
      'no-useless-constructor': 'error',
      'no-useless-rename': 'error',
      'prefer-arrow-callback': [
        'error',
        {
          allowNamedFunctions: false
        }
      ],
      'prefer-exponentiation-operator': 'error',
      'prefer-numeric-literals': 'error',
      'prefer-object-has-own': 'error',
      'prefer-spread': 'error',
      'prefer-template': 'error',
      'sort-imports': [
        'warn',
        {
          ignoreCase: true,
          ignoreDeclarationSort: true
        }
      ],
      'symbol-description': 'error',
      'no-promise-executor-return': 'error',
      'no-template-curly-in-string': 'warn',
      'getter-return': 'error',
      'no-dupe-args': 'error',
      'no-dupe-keys': 'error',
      'no-func-assign': 'error',
      'no-import-assign': 'error',
      'no-inner-declarations': 'error',
      'no-obj-calls': 'error',
      'no-setter-return': 'error',
      'no-unexpected-multiline': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true
        }
      ],
      '@typescript-eslint/no-explicit-any': 'off'
    }
  },
  {
    files: [
      'tests/**/*.ts',
      'tests/**/*.js',
      'dev/tests/**/*.ts',
      'scripts/**/*.test.ts',
      '**/*.test.ts',
      '**/*.test.js',
      '**/*.test.mjs'
    ],
    rules: {
      'no-restricted-syntax': ['error', PRIVATE_FIELDS],
      'max-lines': 'off',
      'max-nested-callbacks': 'off',
      '@typescript-eslint/no-unused-vars': 'off'
    }
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['src/lib/preloadRecovery.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'solid-js',
              importNames: ['lazy'],
              message: 'Take lazyChunk from lib/preloadRecovery: a plain lazy() keeps a failed chunk for good.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['tests/e2e/**/*.spec.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@playwright/test',
              importNames: ['test'],
              message: 'Take test from ./network-guard, which fails a test whose page reaches past the local servers.'
            }
          ]
        }
      ]
    }
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    rules: {
      'no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_'
        }
      ],
      '@typescript-eslint/no-unused-vars': 'off'
    }
  },
  {
    files: [
      'src/**/*.{ts,tsx}',
      'shared/**/*.ts',
      'functions/**/*.{ts,js}',
      'scripts/**/*.{ts,mjs,js}',
      '.github/scripts/**/*.{ts,mjs,js}'
    ],
    rules: {
      complexity: ['error', 12],
      'max-depth': ['error', 3],
      'max-params': ['error', 4],
      'max-lines-per-function': ['error', { max: 100, skipBlankLines: true, skipComments: true }]
    }
  },
  {
    files: ['src/**/*.tsx'],
    rules: {
      'max-lines-per-function': ['error', { max: 250, skipBlankLines: true, skipComments: true }]
    }
  },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.frontend.json', './tsconfig.json', './tsconfig.node.json'],
        tsconfigRootDir: root
      }
    },
    rules: {
      'no-return-await': 'off',
      'default-case': 'off',
      'consistent-return': 'off',
      '@typescript-eslint/consistent-return': 'error',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'file', path: 'node_modules/@types/node/test.d.ts', name: ['test', 'it', 'describe'] }
          ]
        }
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error'
    }
  },
  {
    files: ['src/**/*.{ts,tsx}', 'shared/**/*.ts', 'functions/**/*.ts', 'scripts/**/*.ts', 'demo/**/*.{ts,tsx}'],
    ignores: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/use-unknown-in-catch-callback-variable': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/consistent-type-assertions': [
        'error',
        { assertionStyle: 'as', objectLiteralTypeAssertions: 'never' }
      ]
    }
  },
  {
    // Solid types a resource's error as any, so .tsx stays out of the unsafe-any rules.
    // scrollRestore.ts returns an untyped `new Map()`; the router it imports can't load
    // under node:test, so no change to it can meet the changed-line coverage gate yet.
    files: ['src/**/*.ts', 'shared/**/*.ts', 'functions/**/*.ts', 'scripts/**/*.ts', 'demo/**/*.ts'],
    ignores: ['**/*.test.ts', 'src/lib/scrollRestore.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error'
    }
  },
  {
    // src/ keeps any for Solid's lazy(), whose component constraint is Component<any>.
    files: ['shared/**/*.ts', 'functions/**/*.ts', 'scripts/**/*.ts', 'demo/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-properties': [
        'error',
        {
          object: 'Math',
          property: 'random',
          message: 'Use crypto.getRandomValues for anything a person could guess, such as event codes (see b941e86c).'
        }
      ]
    }
  }
];
