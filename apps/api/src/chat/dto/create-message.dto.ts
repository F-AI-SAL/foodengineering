import { IsNotEmpty, IsString, MaxLength } from "class-validator";

/** Sender identity is taken from the session, never from the body. */
export class CreateChatMessageDto {
  @IsString()
  threadId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  message!: string;
}
