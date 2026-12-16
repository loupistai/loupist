{
  "targets": [
    {
      "target_name": "knowledge",
      "sources": ["addon.c"],
      "configurations": {
        "Release": {
          "msvs_settings": {
            "VCCLCompilerTool": { "RuntimeLibrary": 2 }
          }
        }
      },
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions!": ["-std:c++20", "/std:c++20"],
          "LanguageStandard": "stdcpp20",
          "LanguageStandard_C": "stdc11"
        }
      },
      "libraries": [
        "<(module_root_dir)/release/loupist_knowledge_node.lib",
        "advapi32.lib", "bcrypt.lib", "dbghelp.lib", "ntdll.lib",
        "ole32.lib", "userenv.lib", "ws2_32.lib", "synchronization.lib"
      ]
    }
  ]
}
