!macro customUnInstall
  ${IfNot} ${isUpdated}
    IfFileExists "$INSTDIR\resources\luna\luna.exe" 0 +2
    ExecWait '"$INSTDIR\resources\luna\luna.exe" path remove'
  ${EndIf}
!macroend
