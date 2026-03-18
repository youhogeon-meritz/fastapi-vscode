# FastAPI extension for Visual Studio Code (를 개조한 것)

## 원본 README
[fastapi/fastapi-vscode](https://github.com/fastapi/fastapi-vscode)

## 변경 사항
* `include_router`가 다른 곳에 존재해도 router들을 잘 인식하도록 함
* `include_router`의 prefix를 감지하도록 함
* endpoint 우클릭 메뉴에 `Open as HTTP` 추가
* 설정을 통해 url에서 특정 문자열을 치환할 수 있도록 함